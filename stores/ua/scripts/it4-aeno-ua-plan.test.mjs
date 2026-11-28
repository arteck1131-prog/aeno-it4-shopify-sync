import test from "node:test";
import assert from "node:assert/strict";
import { assertUaCoverage, buildUaPlan } from "./it4-aeno-ua-plan.mjs";

const feed = (sku, values = {}) => ({ sku, currency: "UAH", price: "100.00", stock: 5, priceError: null, stockError: null, ...values });
const variant = (sku, values = {}) => ({
  id: `variant-${sku}`,
  sku,
  price: "90.00",
  compareAtPrice: null,
  inventoryItemId: `inventory-${sku}`,
  tracked: true,
  available: 4,
  product: { id: `product-${sku}`, title: sku, handle: sku.toLowerCase(), status: "ACTIVE", vendor: "AENO" },
  ...values,
});

test("UA plan updates price and inventory independently", () => {
  const plan = buildUaPlan([feed("A")], [variant("A")]);
  assert.equal(plan.rows[0].price.status, "update");
  assert.equal(plan.rows[0].inventory.status, "update");
});

test("UA active promotion protects price but not stock", () => {
  const plan = buildUaPlan([feed("A")], [variant("A", { price: "80.00", compareAtPrice: "120.00" })]);
  assert.equal(plan.rows[0].price.status, "protected");
  assert.equal(plan.rows[0].price.reason, "active-promo");
  assert.equal(plan.rows[0].inventory.status, "update");
});

test("UA large price changes require an explicit allowlist", () => {
  const guarded = buildUaPlan([feed("A", { price: "50.00" })], [variant("A", { price: "100.00" })]);
  assert.equal(guarded.rows[0].price.status, "guarded");
  const approved = buildUaPlan([feed("A", { price: "50.00" })], [variant("A", { price: "100.00" })], { allowLargePriceSkus: new Set(["A"]) });
  assert.equal(approved.rows[0].price.status, "update");
});

test("UA invalid price does not block a valid stock update", () => {
  const plan = buildUaPlan([feed("A", { price: null, priceError: "invalid-retail-price" })], [variant("A")]);
  assert.equal(plan.rows[0].price.status, "skip");
  assert.equal(plan.rows[0].inventory.status, "update");
});

test("UA coverage guard accepts the confirmed 125 of 128 shape", () => {
  const feeds = Array.from({ length: 128 }, (_, index) => feed(`SKU${index}`));
  const variants = feeds.slice(0, 125).map((row) => variant(row.sku));
  const plan = buildUaPlan(feeds, variants);
  assert.doesNotThrow(() => assertUaCoverage(plan, feeds.length));
  assert.equal(plan.missingInShopify.length, 3);
});

test("UA duplicate Shopify SKU and unsafe coverage fail closed", () => {
  assert.throws(() => buildUaPlan([feed("A")], [variant("A"), variant("A")]), /duplicate-Shopify-SKU/);
  const feeds = Array.from({ length: 128 }, (_, index) => feed(`SKU${index}`));
  const variants = feeds.slice(0, 50).map((row) => variant(row.sku));
  assert.throws(() => assertUaCoverage(buildUaPlan(feeds, variants), feeds.length), /unsafe-UA-SKU-coverage/);
});
