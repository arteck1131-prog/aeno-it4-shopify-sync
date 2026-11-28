import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,readFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {planRetail} from "./it4-aeno-ro-retail.mjs";
import {syncRoMarket} from "./it4-aeno-ro-market-prices.mjs";

const variant={sku:"A",id:"v1",price:"10.00",product:{id:"p1",vendor:"AENO"},compareAtPrice:null};
const feed={sku:"A",money:"20",currency:"RON"};
test("match exactly and never replace an unknown, duplicate or invalid retail price",()=>{
  const plan=(f,v=[variant])=>planRetail(f,v)[0];
  assert.equal(plan([feed]).target,"20.00");
  assert.equal(plan([{...feed,money:"10"}]).decision,"equal");
  for(const money of [null,0,-1,"NaN","1e5"])assert.equal(plan([{...feed,money}]).reason,"invalid-retail");
  assert.equal(plan([{...feed,currency:"EUR"}]).reason,"wrong-currency");
  assert.equal(plan([feed,feed]).reason,"duplicate-sku");
  assert.equal(plan([feed],[variant,variant]).reason,"duplicate-sku");
  assert.equal(plan([], [variant]).reason,"no-xml-price");
  assert.equal(plan([feed], []).reason,"no-shopify-variant");
  assert.ok(planRetail([{...feed,sku:"a"}],[variant]).every(r=>r.decision==="skip"));
  const promo=plan([feed],[{...variant,compareAtPrice:"30.00"}]);
  assert.equal(promo.decision,"protected");
  assert.equal(promo.reason,"active-base-promo-protected");
});

test("market prices preserve compare-at, avoid redundant writes, and roll back only receipts",async()=>{
  const list="gid://shopify/PriceList/32632996182";
  const pageInfo={hasNextPage:false};
  const price=amount=>({amount,currencyCode:"RON"});
  let amount="11.00",region="RO",writes=0,compareAt=null;
  const record=()=>({variant:{id:"v1",sku:"A"},price:price(amount),compareAtPrice:compareAt?price(compareAt):null});
  const api=async(q,v)=>{
    if(q.includes("query RoFixed"))return {priceList:{id:list,currency:"RON",fixedPricesCount:1,catalog:{id:"gid://shopify/MarketCatalog/197671944534",status:"ACTIVE",markets:{pageInfo,nodes:[{id:"gid://shopify/Market/116683604310",regions:{pageInfo,nodes:[{code:region}]}}]}},prices:{pageInfo,nodes:[record()]}}};
    if(q.includes("mutation RoFixedWrite")){
      assert.deepEqual(v.prices,[{variantId:"v1",price:price(v.prices[0].price.amount)}]);
      amount=v.prices[0].price.amount;writes++;return {priceListFixedPricesUpdate:{pricesAdded:[record()],userErrors:[]}};
    }
    if(q.includes("query RoEffective"))return {nodes:v.ids.map(id=>({id,contextualPricing:{price:price(id==="v1"?amount:"20.00")}}))};
    throw Error("unexpected query");
  };
  const eligible=[{sku:"A",variantId:"v1",decision:"equal",target:"20.00"},{sku:"B",variantId:"v2",decision:"equal",target:"20.00"},{sku:"X",decision:"skip"}];
  const dir=()=>mkdtemp(path.join(tmpdir(),"aeno-ro-test-"));
  async function run(mode,opts={}){const d=await dir();return {dir:d,stats:await syncRoMarket({api,mode,eligible,dir:d,...opts})};}
  assert.equal((await run("Preview")).stats.written,0);
  const first=await run("Prices");
  assert.equal(first.stats.errors,0);assert.equal(writes,1);assert.equal(amount,"20.00");
  assert.equal((await run("Scheduled")).stats.written,0);assert.equal(writes,1);
  const snap=path.join(first.dir,"before.json");
  assert.equal(JSON.parse(await readFile(path.join(first.dir,"market-receipts.jsonl"),"utf8")).variantId,"v1");
  amount="19.00";assert.equal((await run("Rollback",{snapshot:snap})).stats.errors,1);assert.equal(writes,1);
  amount="20.00";assert.equal((await run("Rollback",{snapshot:snap})).stats.written,1);assert.equal(amount,"11.00");
  region="UA";await assert.rejects(run("Prices"),/Romania-only/);assert.equal(writes,2);
});

test("market promotion remains untouched when XML retail price changes",async()=>{
  const list="gid://shopify/PriceList/32632996182",pageInfo={hasNextPage:false};
  const price=amount=>({amount,currencyCode:"RON"});
  let writes=0;
  const api=async(q,v)=>{
    if(q.includes("query RoFixed"))return {priceList:{id:list,currency:"RON",fixedPricesCount:1,
      catalog:{id:"gid://shopify/MarketCatalog/197671944534",status:"ACTIVE",markets:{pageInfo,nodes:[{id:"gid://shopify/Market/116683604310",regions:{pageInfo,nodes:[{code:"RO"}]}}]}},
      prices:{pageInfo,nodes:[{variant:{id:"v1",sku:"A"},price:price("399.99"),compareAtPrice:price("619.99")}]}}};
    if(q.includes("mutation RoFixedWrite")){writes++;throw Error("promotion must not be written");}
    if(q.includes("query RoEffective"))return {nodes:v.ids.map(id=>({id,contextualPricing:{price:price("399.99")}}))};
    throw Error("unexpected query");
  };
  const dir=await mkdtemp(path.join(tmpdir(),"aeno-ro-promo-test-"));
  const stats=await syncRoMarket({api,mode:"Prices",eligible:[{sku:"A",variantId:"v1",decision:"equal",target:"620.01"}],dir});
  assert.equal(stats.written,0);assert.equal(stats.promoProtected,1);assert.equal(stats.errors,0);assert.equal(writes,0);
  const result=JSON.parse(await readFile(path.join(dir,"market-result.json"),"utf8"));
  assert.equal(result.rows[0].status,"protected");
  assert.equal(result.rows[0].feedTarget,"620.01");
  assert.equal(result.rows[0].target,"399.99");
});
