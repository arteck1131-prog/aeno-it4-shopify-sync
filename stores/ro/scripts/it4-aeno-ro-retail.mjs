import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { syncRoMarket } from "./it4-aeno-ro-market-prices.mjs";

const shop = "fznmjn-e0.myshopify.com";
const fields = "id sku price compareAtPrice barcode product{id vendor handle title status}";
const query = `query RoPrices($cursor:String){shop{primaryDomain{host} currencyCode} productVariants(first:100,after:$cursor){pageInfo{hasNextPage endCursor} nodes{${fields}}}}`;
const one = `query RoPrice($id:ID!){productVariant(id:$id){${fields}}}`;
const mutation = `mutation RoRetail($product:ID!,$variants:[ProductVariantsBulkInput!]!){ productVariantsBulkUpdate(productId:$product,variants:$variants){productVariants{id price compareAtPrice} userErrors{code field}}}`;
const writeJson=(file,data)=>writeFile(file,JSON.stringify(data,null,2)+"\n",{flag:"wx"});
function money(value, zero=false) {
  const s=String(value??"").trim();
  if(!/^\d{1,10}(?:\.\d{1,2})?$/.test(s) || (!zero && Number(s)===0)) return null;
  return Number(s).toFixed(2);
}
const key=s=>String(s??"").trim();
function groups(rows) {
  const g=new Map();
  for(const r of rows){const k=key(r.sku);if(!g.has(k)) g.set(k,[]);g.get(k).push(r);}
  return g;
}
export function planRetail(feed,variants) {
  const fg=groups(feed),vg=groups(variants), rows=[];
  for (const sku of new Set([...fg.keys(),...vg.keys()])) {
    const f=fg.get(sku)||[],v=vg.get(sku)||[];
    for (const item of v.length?v:[null]) {
      const current=money(item?.price,true),target=f.length===1?money(f[0].money):null;
      let reason=!sku?"empty-sku":(!f.length?"no-xml-price":!v.length?"no-shopify-variant":
        f.length!==1||v.length!==1?"duplicate-sku":item.product?.vendor?.trim().toUpperCase()!=="AENO"?"wrong-vendor":
        f[0].currency!=="RON"?"wrong-currency":!target?"invalid-retail":!current?"invalid-shop-price":null);
      const compareAt=item?.compareAtPrice==null?null:money(item.compareAtPrice,true);
      if(!reason&&item?.compareAtPrice!=null){
        reason=!compareAt?"invalid-base-compare-at":Number(compareAt)>Number(current)?"active-base-promo-protected":"base-compare-at-protected";
      }
      rows.push({sku,variantId:item?.id??null,productId:item?.product?.id??null,current,target,compareAt:item?.compareAtPrice??null,
        decision:reason?.endsWith("-protected")?"protected":reason?"skip":current===target?"equal":"update",reason});
    }
  }
  return rows;
}
async function catalog(api) {
  let cursor=null;const rows=[];
  do {
    const d=await api(query,{cursor});
    if(d?.shop?.primaryDomain?.host!=="aeno.ro" || d.shop.currencyCode!=="RON" || !Array.isArray(d.productVariants?.nodes)) throw Error("unexpected-RO-store");
    rows.push(...d.productVariants.nodes);
    const p=d.productVariants.pageInfo;
    if(p.hasNextPage && (!p.endCursor || p.endCursor===cursor)) throw Error("invalid-catalog-cursor");
    cursor=p.hasNextPage?p.endCursor:null;
  }while(cursor);
  return rows;
}
async function setOne(api,r) {
  const v=(await api(one,{id:r.variantId})).productVariant;
  if(!v||v.id!==r.variantId||key(v.sku)!==r.sku||v.product.id!==r.productId||v.product.vendor.toUpperCase()!=="AENO"||
     money(v.price,true)!==r.current || v.compareAtPrice!==r.compareAt) throw Error("variant-or-price-changed-before-write");
  const p=(await api(mutation,{product:r.productId,variants:[{id:r.variantId,price:r.target}]})).productVariantsBulkUpdate;
  if(!p||p.userErrors?.length||p.productVariants?.length!==1) throw Error("shopify-rejected:"+String(p?.userErrors?.[0]?.code||"response"));
  const a=p.productVariants[0];
  if(a.id!==r.variantId||money(a.price,true)!==r.target||a.compareAtPrice!==r.compareAt) throw Error("unverified-price-response");
}
function rollbackRows(snap,receipts,variants) {
  if(snap?.store!==shop||snap.currency!=="RON"||snap.source!=="RO-705-PriceAvail"||!["Pilot","Prices","Scheduled"].includes(snap.mode))throw Error("invalid-rollback-source");
  const byId=new Map(variants.map(v=>[v.id,v])), byReceipt=new Map(receipts.map(r=>[r.variantId,r]));
  return snap.plan.filter(r=>byReceipt.has(r.variantId)).map(r=>{
    const v=byId.get(r.variantId),current=money(v?.price,true),receipt=byReceipt.get(r.variantId);
    if(!v||receipt.sku!==r.sku||receipt.target!==r.target||key(v.sku)!==r.sku||v.product.id!==r.productId||v.compareAtPrice!==r.compareAt||
       !money(r.current,true)||![r.target,r.current].includes(current))return {...r,decision:"error",reason:"rollback-conflict"};
    return {...r,current,target:r.current,decision:current===r.current?"equal":"update",reason:null};
  });
}
export async function runRetail({mode,sku,snapshot,outRoot,api,source,expectCurrent,expectTarget}) {
  if(!["Preview","Pilot","Prices","Scheduled","Rollback"].includes(mode) || (mode==="Pilot" && !sku) ||
      (sku && !["Pilot","Rollback"].includes(mode)))throw Error("invalid-RO-retail-mode");
  const before=await catalog(api);
  let plan,feedAt=null;
  if(mode==="Rollback"){
    if(!snapshot || path.basename(snapshot)!=="before.json")throw Error("expected-run-before.json");
    const s=JSON.parse(await readFile(snapshot,"utf8")), raw=await readFile(path.join(path.dirname(snapshot),"receipts.jsonl"),"utf8");
    plan=rollbackRows(s,raw.trim()?raw.trim().split(/\r?\n/).map(l=>JSON.parse(l)):[],before);
  } else {
    const age=Date.now()-Date.parse(source?.at);
    if(source?.source!=="RO-705-PriceAvail" || !source?.rows?.length || !Number.isFinite(age) || age< -60000 || age>600000)throw Error("invalid-or-stale-RO-retail-feed");
    feedAt=source.at;plan=planRetail(source.rows,before);
    if(!plan.some(r=>["update","equal","protected"].includes(r.decision)))throw Error("no-eligible-RO-prices");
  }
  const selected=sku?plan.filter(r=>r.sku===sku):plan;
  if(sku && mode!=="Rollback" && (selected.length!==1 || !["update","equal"].includes(selected[0].decision)))throw Error("pilot-sku-not-eligible");
  if(mode==="Pilot" && ((expectCurrent && selected[0].current!==expectCurrent)||(expectTarget && selected[0].target!==expectTarget)))throw Error("pilot-price-expectation-changed");
  const dir=path.join(outRoot,"retail-runs",Date.now()+"-"+randomUUID());await mkdir(dir,{recursive:true});
  await writeJson(path.join(dir,"before.json"),{store:shop,currency:"RON",source:"RO-705-PriceAvail",mode,feedAt,variants:before,plan:selected});
  const receiptFile=path.join(dir,"receipts.jsonl");await writeFile(receiptFile,"",{flag:"wx"});
  let written=0;
  if(mode!=="Preview"){
    for(const r of selected.filter(r=>r.decision==="update")){
      try{await setOne(api,r);}
      catch(e){r.decision="error";r.reason=/^(variant-or-price|shopify-rejected|unverified-price)/.test(e.message)?e.message:"shopify-request-failed";continue;}
      await appendFile(receiptFile,JSON.stringify({sku:r.sku,variantId:r.variantId,target:r.target})+"\n");
      r.decision="written";written++;
    }
    const after=await catalog(api);await writeJson(path.join(dir,"after.json"),after);
    const byId=new Map(after.map(r=>[r.id,r]));
    for(const r of selected.filter(r=>r.decision==="written"||r.decision==="equal")){
      const v=byId.get(r.variantId);
      if(!v||v.product.id!==r.productId||key(v.sku)!==r.sku||money(v.price,true)!==r.target||v.compareAtPrice!==r.compareAt){
        r.decision="error";r.reason="post-read-mismatch";
      }
    }
  }
  const marketResult=await syncRoMarket({api,mode,eligible:selected,dir,sku,snapshot});
  const errors=selected.filter(r=>r.decision==="error").length+marketResult.errors;
  const summary={store:shop,mode,feedAt,variants:before.length,xmlRows:source?.rows?.length??null,
    changes:selected.filter(r=>["update","written","error"].includes(r.decision)).length,written,equal:selected.filter(r=>r.decision==="equal").length,
    protected:selected.filter(r=>r.decision==="protected").length,skipped:selected.filter(r=>r.decision==="skip").length,
    market:marketResult,errors,status:errors?"PARTIAL":"PASS",completedAt:new Date().toISOString(),dir};
  await writeJson(path.join(dir,"result.json"),{summary,rows:selected});
  await writeFile(path.join(outRoot,"retail-last.json"),JSON.stringify(summary,null,2)+"\n");
  return summary;
}
