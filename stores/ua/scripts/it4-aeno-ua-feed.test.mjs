import test from "node:test";
import assert from "node:assert/strict";
import { assertUaFeedSource, parseUaXml } from "./it4-aeno-ua-feed.mjs";

const row = (index, overrides = {}) => {
  const values = { sku: `SKU${String(index).padStart(3, "0")}`, price: "1699", stock: "31", currency: "UAH", vendor: "AENO", ...overrides };
  return `<PRICE><WIC>${values.sku}</WIC><RETAIL_PRICE>${values.price}</RETAIL_PRICE><AVAIL>${values.stock}</AVAIL><CURRENCY_CODE>${values.currency}</CURRENCY_CODE><VENDOR_NAME>${values.vendor}</VENDOR_NAME></PRICE>`;
};
const xml = (rows) => `<CONTENT><PRICES>${rows.join("")}</PRICES></CONTENT>`;
const hundred = (change) => Array.from({ length: 100 }, (_, index) => row(index, index === 0 ? change : {}));

test("UA endpoint is locked to authenticated HTTPS source 508", () => {
  const valid = "https://services.it4profit.com/product/en/508/PriceAvail.xml?USERNAME=user&PASSWORD=pass";
  assert.equal(assertUaFeedSource(valid).pathname, "/product/en/508/PriceAvail.xml");
  for (const bad of [
    "http://services.it4profit.com/product/en/508/PriceAvail.xml?USERNAME=u&PASSWORD=p",
    "https://services.it4profit.com/product/en/705/PriceAvail.xml?USERNAME=u&PASSWORD=p",
    "https://example.com/product/en/508/PriceAvail.xml?USERNAME=u&PASSWORD=p",
    "https://services.it4profit.com/product/en/508/PriceAvail.xml?USERNAME=u",
  ]) assert.throws(() => assertUaFeedSource(bad), /wrong-UA-feed/);
});

test("UA parser preserves valid price and stock", () => {
  const parsed = parseUaXml(xml(hundred()));
  assert.equal(parsed.length, 100);
  assert.deepEqual(parsed[0], { sku: "SKU000", currency: "UAH", price: "1699.00", stock: 31, priceError: null, stockError: null });
});

test("UA parser preserves WIC case for exact local parity", () => {
  const parsed = parseUaXml(xml(hundred({ sku: "aBc" })));
  assert.equal(parsed[0].sku, "aBc");
});

test("UA invalid price or stock is isolated to its SKU", () => {
  const invalidPrice = parseUaXml(xml(hundred({ price: "0" })))[0];
  assert.equal(invalidPrice.price, null);
  assert.equal(invalidPrice.priceError, "invalid-retail-price");
  assert.equal(invalidPrice.stock, 31);
  const invalidStock = parseUaXml(xml(hundred({ stock: "-1" })))[0];
  assert.equal(invalidStock.stock, null);
  assert.equal(invalidStock.stockError, "invalid-avail");
  assert.equal(invalidStock.price, "1699.00");
});

test("UA duplicate SKU and truncated feed are rejected", () => {
  const duplicate = hundred();
  duplicate[1] = row(0);
  assert.throws(() => parseUaXml(xml(duplicate)), /duplicate/);
  assert.throws(() => parseUaXml(xml(hundred().slice(0, 99))), /unexpected-UA-feed-size/);
});
