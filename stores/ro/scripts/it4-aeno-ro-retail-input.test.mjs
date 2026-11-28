import test from "node:test";
import assert from "node:assert/strict";
import { assertRetailSource, parseRetailXml } from "./it4-aeno-ro-retail-input.mjs";

const xml = (rows) => `<CONTENT><PRICES>${rows.join("")}</PRICES></CONTENT>`;
const row = ({ sku = "AHD0003", price = "619.99", currency = "RON", vendor = "AENO" } = {}) =>
  `<PRICE><WIC>${sku}</WIC><RETAIL_PRICE>${price}</RETAIL_PRICE><CURRENCY_CODE>${currency}</CURRENCY_CODE><VENDOR_NAME>${vendor}</VENDOR_NAME></PRICE>`;

test("retail XML is reduced to non-secret validated price rows", () => {
  assert.deepEqual(parseRetailXml(xml([row(), row({ sku: "OTHER", vendor: "OTHER" })])), [
    { sku: "AHD0003", money: "619.99", currency: "RON" },
  ]);
});

test("invalid money, currency and duplicate SKU are rejected", () => {
  assert.throws(() => parseRetailXml(xml([row({ price: "0" })])), /invalid-retail-row/);
  assert.throws(() => parseRetailXml(xml([row({ currency: "EUR" })])), /invalid-retail-row/);
  assert.throws(() => parseRetailXml(xml([row(), row()])), /duplicate/);
});

test("retail endpoint is locked to HTTPS source 705", () => {
  assert.equal(assertRetailSource("https://services.it4profit.com/product/en/705/PriceAvail.xml?USERNAME=x&PASSWORD=y").pathname,
    "/product/en/705/PriceAvail.xml");
  for (const bad of [
    "http://services.it4profit.com/product/en/705/PriceAvail.xml",
    "https://services.it4profit.com/product/en/508/PriceAvail.xml",
    "https://example.com/product/en/705/PriceAvail.xml",
  ]) assert.throws(() => assertRetailSource(bad), /wrong-retail-source/);
});
