import {appendFile,readFile,writeFile} from "node:fs/promises";
import path from "node:path";

const list="gid://shopify/PriceList/32632996182",catalog="gid://shopify/MarketCatalog/197671944534",market="gid://shopify/Market/116683604310";
const fixedQuery=`query RoFixed($list:ID!,$cursor:String){priceList(id:$list){id currency fixedPricesCount catalog{id status ... on MarketCatalog{markets(first:2){pageInfo{hasNextPage} nodes{id regions(first:2){pageInfo{hasNextPage} nodes{... on MarketRegionCountry{code}}}}}}} prices(first:100,after:$cursor,originType:FIXED){pageInfo{hasNextPage endCursor} nodes{price{amount currencyCode} compareAtPrice{amount currencyCode} variant{id sku}}}}}`;
const mut=`mutation RoFixedWrite($list:ID!,$prices:[PriceListPriceInput!]!){priceListFixedPricesUpdate(priceListId:$list,pricesToAdd:$prices,variantIdsToDelete:[]){pricesAdded{price{amount currencyCode} compareAtPrice{amount currencyCode} variant{id}} userErrors{code field}}}`;
async function fixed(api){
  const out=new Map();let cursor=null;
  do{
    const p=(await api(fixedQuery,{list,cursor})).priceList,c=p?.catalog,m=c?.markets?.nodes?.[0],regions=m?.regions;
    if(!p||p.id!==list||p.currency!=="RON"||c.id!==catalog||c.status!=="ACTIVE"||c.markets.pageInfo.hasNextPage||
       c.markets.nodes.length!==1||m?.id!==market||regions?.pageInfo.hasNextPage||regions?.nodes.length!==1||regions.nodes[0].code!=="RO")
      throw Error("Romania-only price-list identity changed");
    for(const x of p.prices.nodes){
      if(x.price.currencyCode!=="RON" || out.has(x.variant.id))throw Error("invalid-RO-fixed-price");
      out.set(x.variant.id,{sku:x.variant.sku,variantId:x.variant.id,current:Number(x.price.amount).toFixed(2),compareAt:x.compareAtPrice});
    }
    cursor=p.prices.pageInfo.hasNextPage?p.prices.pageInfo.endCursor:null;
    if(!cursor&&out.size!==p.fixedPricesCount)throw Error("incomplete-RO-price-list");
  }while(cursor);
  return out;
}
export async function syncRoMarket({api,mode,eligible,dir,sku,snapshot}){
  const current=await fixed(api), all=[];
  const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
  if(mode==="Rollback"){
    let saved;
    try{saved=JSON.parse(await readFile(path.join(path.dirname(snapshot),"market-before.json"),"utf8"));}
    catch(e){if(e.code==="ENOENT")return {written:0,errors:0,info:"base-only-original-run"};throw e;}
    if(saved.list!==list||saved.market!==market)throw Error("wrong-market-rollback");
    const lines=(await readFile(path.join(path.dirname(snapshot),"market-receipts.jsonl"),"utf8")).trim();
    const receipts=new Map((lines?lines.split(/\r?\n/):[]).map(x=>{const r=JSON.parse(x);return [r.variantId,r];}));
    for(const r of saved.plan.filter(r=>receipts.has(r.variantId)&&(!sku||r.sku===sku))){
      const now=current.get(r.variantId);
      if(!now||now.sku!==r.sku||!same(now.compareAt,r.compareAt)||![r.current,r.target].includes(now.current)||receipts.get(r.variantId).target!==r.target)
        all.push({...r,status:"error",reason:"rollback-conflict"});
      else all.push({...now,target:r.current,status:now.current===r.current?"equal":"update"});
    }
  }else{
    for(const r of eligible.filter(x=>["equal","written","update"].includes(x.decision))){
      const x=current.get(r.variantId);
      if(!x)continue; // No fixed override: the Romanian price inherits the base price.
      if(x.sku!==r.sku){all.push({...x,status:"error",reason:"identity-conflict"});continue;}
      const compareAmount=x.compareAt?.amount==null?null:Number(x.compareAt.amount).toFixed(2);
      if(x.compareAt){
        const active=compareAmount!==null&&Number(compareAmount)>Number(x.current);
        all.push({...x,target:x.current,feedTarget:r.target,status:"protected",
          reason:active?"active-market-promo-protected":"market-compare-at-protected"});
        continue;
      }
      all.push({...x,target:r.target,status:x.current===r.target?"equal":"update"});
    }
  }
  await writeFile(path.join(dir,"market-before.json"),JSON.stringify({list,market,plan:all},null,2),{flag:"wx"});
  const receipts=path.join(dir,"market-receipts.jsonl");await writeFile(receipts,"",{flag:"wx"});
  let written=0;
  if(mode!=="Preview"){
    const updates=all.filter(x=>x.status==="update");
    for(let i=0;i<updates.length;i+=15){
      const batch=updates.slice(i,i+15);
      const prices=batch.map(r=>({variantId:r.variantId,price:{amount:r.target,currencyCode:"RON"},...(r.compareAt?{compareAtPrice:r.compareAt}:{})}));
      const d=(await api(mut,{list,prices})).priceListFixedPricesUpdate;
      const confirmed=new Map((d?.pricesAdded||[]).map(p=>[p.variant.id,p]));
      for(const r of batch){
        const x=confirmed.get(r.variantId);
        if(!x || x.price.currencyCode!=="RON"||Number(x.price.amount).toFixed(2)!==r.target||!same(x.compareAtPrice,r.compareAt)){
          r.status="error";r.reason="unconfirmed-market-write";continue;
        }
        r.status="written";written++;
        await appendFile(receipts,JSON.stringify({sku:r.sku,variantId:r.variantId,target:r.target})+"\n");
      }
    }
    const after=await fixed(api);
    for(const r of all.filter(x=>x.status!=="error")){
      const a=after.get(r.variantId);
      if(!a||a.current!==r.target||!same(a.compareAt,r.compareAt)){r.status="error";r.reason="fixed-price-post-read";}
    }
    if(mode!=="Rollback"){
      const want=eligible.filter(x=>["equal","written","update"].includes(x.decision));
      const marketExpected=new Map(all.filter(x=>x.status!=="error").map(x=>[x.variantId,x.target]));
      for(let i=0;i<want.length;i+=50){
        const batch=want.slice(i,i+50);
        const d=await api("query RoEffective($ids:[ID!]!){nodes(ids:$ids){... on ProductVariant{id sku contextualPricing(context:{country:RO}){price{amount currencyCode}}}}}",{ids:batch.map(r=>r.variantId)});
        const actual=new Map(d.nodes.filter(Boolean).map(x=>[x.id,x]));
        for(const r of batch){
          const a=actual.get(r.variantId)?.contextualPricing?.price;
          const expected=marketExpected.get(r.variantId)??r.target;
          if(a?.currencyCode!=="RON"||Number(a?.amount).toFixed(2)!==expected)
            all.push({sku:r.sku,variantId:r.variantId,status:"error",reason:"Romanian-customer-price-mismatch",target:expected,actual:a});
        }
      }
    }
  }
  const stats={fixedTotal:current.size,changes:all.filter(x=>["update","written"].includes(x.status)).length,written,
    promoProtected:all.filter(x=>x.status==="protected").length,errors:all.filter(x=>x.status==="error").length};
  await writeFile(path.join(dir,"market-result.json"),JSON.stringify({stats,rows:all},null,2),{flag:"wx"});
  return stats;
}
