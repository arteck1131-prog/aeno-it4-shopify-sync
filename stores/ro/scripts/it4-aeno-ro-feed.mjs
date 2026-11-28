function assertRoFeedSource(source) {
  const url = new URL(source);
  if (url.protocol !== "https:" || url.hostname !== "www.it4profit.com" ||
      url.pathname !== "/connector/B2B/p2b2b.jsp" ||
      url.searchParams.getAll("cid").length !== 1 || url.searchParams.get("cid") !== "705" ||
      url.searchParams.getAll("mode").length !== 1 || url.searchParams.get("mode") !== "all" ||
      [...url.searchParams.keys()].some((key) => !["cid", "mode"].includes(key))) {
    throw new Error("RO inventory is locked to the existing HTTPS IT4 cid=705 connector.");
  }
}

function parseRoStockFeed(text) {
  const document = JSON.parse(String(text).replace(/^\uFEFF/, ""));
  if (!Array.isArray(document) || !document.length) throw new Error("RO connector must return a nonempty JSON array.");
  const rows = [];
  const seen = new Set();
  for (const item of document) {
    if (String(item.vendor_name || "").trim().toUpperCase() !== "AENO") continue;
    const sku = String(item.wic || "").trim().toUpperCase();
    if (!sku || seen.has(sku)) throw new Error(`Missing or duplicate RO feed SKU: ${sku || "<empty>"}`);
    seen.add(sku);
    const currency = String(item.currency_code || "").trim().toUpperCase();
    if (currency !== "RON") throw new Error(`RO feed currency is not RON for ${sku}.`);
    if (!Object.hasOwn(item, "free_stock") || item.free_stock === null) {
      throw new Error(`RO free_stock field is missing for ${sku}.`);
    }
    const rawStock = String(item.free_stock).trim();
    if (rawStock && !/^\d+(\.0+)?$/.test(rawStock)) throw new Error(`Invalid RO stock for ${sku}.`);
    // Preserve the established RO connector rule: an empty free_stock means zero.
    const stock = rawStock === "" ? 0 : Number(rawStock);
    if (!Number.isSafeInteger(stock) || stock < 0) throw new Error(`Unsafe RO stock for ${sku}.`);
    const rawPrice = String(item.sales_price_store ?? "").trim();
    const price = /^\d+(\.\d{1,4})?$/.test(rawPrice) ? Number(rawPrice) : null;
    rows.push({ sku, vendor: "AENO", currency, stock, blankStock: rawStock === "", price,
      ean: String(item.ean || "").trim(), description: String(item.ec_description || "").trim() });
  }
  if (!rows.length) throw new Error("RO feed contains no AENO records.");
  return { rows, scanned: document.length };
}

export { assertRoFeedSource, parseRoStockFeed };
