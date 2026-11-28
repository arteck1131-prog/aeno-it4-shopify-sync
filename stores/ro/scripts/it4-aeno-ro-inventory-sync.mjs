import { mkdir, open, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertRoFeedSource, parseRoStockFeed } from "./it4-aeno-ro-feed.mjs";
import { runRetail } from "./it4-aeno-ro-retail.mjs";
import { retryTransient, transientHttpError } from "./aeno-ro-retry.mjs";

const scriptPath = fileURLToPath(import.meta.url);
const scriptDir = path.dirname(scriptPath);
const root = path.resolve(scriptDir, "..");
const defaultOutDir = path.join(root, "data", "it4", "ro-sync");
const executionLockPath = path.join(defaultOutDir, ".execute.lock");
const lockStaleAfterMs = 25 * 60 * 1000;
const roShop = "fznmjn-e0.myshopify.com";
const roCurrency = "RON";
const roVendor = "AENO";
const roLocationId = "gid://shopify/Location/122475872598";
const knownUnmappedSkus = new Set(["AENO-4889", "AEK0006", "AEK0005", "AVS0004"]);
const requestTimeoutMs = 60_000;

const variantsQuery = `#graphql
query AenoRoVariants($cursor: String, $locationId: ID!) {
  shop {
    name
    currencyCode
    primaryDomain { host url }
  }
  productVariants(first: 25, after: $cursor, query: "vendor:AENO") {
    pageInfo { hasNextPage endCursor }
    nodes {
      id
      sku
      price
      inventoryItem {
        id
        tracked
        inventoryLevel(locationId: $locationId) {
          quantities(names: ["available"]) { name quantity }
        }
        inventoryLevels(first: 5) {
          pageInfo { hasNextPage }
          nodes { location { id } quantities(names: ["available", "on_hand", "committed"]) { name quantity } }
        }
      }
      product { id title handle status vendor }
    }
  }
}`;

const inventorySetQuantitiesMutation = `#graphql
mutation AenoRoSetInventory($input: InventorySetQuantitiesInput!, $idempotencyKey: String!) {
  inventorySetQuantities(input: $input) @idempotent(key: $idempotencyKey) {
    inventoryAdjustmentGroup {
      createdAt
      reason
      changes { name delta }
    }
    userErrors { code field message }
  }
}`;

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (!item.startsWith("--")) continue;
    const equalIndex = item.indexOf("=");
    const rawKey = equalIndex === -1 ? item.slice(2) : item.slice(2, equalIndex);
    const rawValue = equalIndex === -1 ? undefined : item.slice(equalIndex + 1);
    const key = rawKey.replace(/-([a-z])/g, (_, char) => char.toUpperCase());
    if (rawValue !== undefined) {
      args[key] = rawValue;
      continue;
    }
    const next = argv[index + 1];
    if (next !== undefined && !next.startsWith("--")) {
      args[key] = next;
      index += 1;
    } else {
      args[key] = "true";
    }
  }
  return args;
}

function boolValue(value, fallback = false) {
  if (value === undefined || value === null || value === "") return fallback;
  return ["1", "true", "yes", "y", "on"].includes(String(value).toLowerCase());
}

function normalizeShop(value) {
  return String(value || "").trim().replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
}

function normalizeSku(value) {
  return String(value || "").trim().toUpperCase();
}

function decodeXml(value = "") {
  return String(value)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#([0-9]+);/g, (_, number) => String.fromCodePoint(Number.parseInt(number, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

function matchBlocks(xml, tagName) {
  const re = new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}>`, "gi");
  return [...String(xml || "").matchAll(re)].map((match) => match[1]);
}

function tagValue(block, tagName) {
  const re = new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}>`, "i");
  const match = String(block || "").match(re);
  return decodeXml(match ? match[1] : "");
}

function strictPositiveMoney(value) {
  const text = String(value || "").trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(text)) return Number.NaN;
  const parsed = Number(text);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : Number.NaN;
}

function strictNonNegativeInteger(value) {
  const text = String(value || "").trim();
  if (!/^\d+$/.test(text)) return Number.NaN;
  const parsed = Number(text);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : Number.NaN;
}

function assertFeedDocument(xml) {
  const source = String(xml || "");
  const openPrices = source.match(/<PRICE\b/gi)?.length || 0;
  const closePrices = source.match(/<\/PRICE>/gi)?.length || 0;
  const hasEnvelope = /<CONTENT\b[^>]*>[\s\S]*<PRICES\b[^>]*>[\s\S]*<\/PRICES>[\s\S]*<\/CONTENT>\s*$/i.test(source);

  if (!hasEnvelope || openPrices === 0 || openPrices !== closePrices) {
    throw new Error("IT4 feed XML is incomplete or malformed.");
  }
}

function parseFeed(xml, vendor, expectedCurrency) {
  assertFeedDocument(xml);
  const rows = [];
  const allCurrencies = new Set();
  const duplicateSkus = new Set();
  const seen = new Set();

  for (const block of matchBlocks(xml, "PRICE")) {
    const rowVendor = tagValue(block, "VENDOR_NAME");
    const currency = tagValue(block, "CURRENCY_CODE").toUpperCase();
    if (currency) allCurrencies.add(currency);
    if (rowVendor.toUpperCase() !== vendor.toUpperCase()) continue;

    const sku = tagValue(block, "WIC").toUpperCase();
    if (!sku) continue;
    if (seen.has(sku)) duplicateSkus.add(sku);
    seen.add(sku);

    const price = strictPositiveMoney(tagValue(block, "RETAIL_PRICE"));
    const stock = strictNonNegativeInteger(tagValue(block, "AVAIL"));
    rows.push({
      sku,
      vendor: rowVendor,
      currency,
      price,
      stock,
      description: tagValue(block, "DESCRIPTION"),
      ean: tagValue(block, "EAN"),
    });
  }

  if (!rows.length) throw new Error(`No ${vendor} rows found in IT4 feed.`);
  if (duplicateSkus.size) throw new Error(`Duplicate feed SKUs: ${[...duplicateSkus].join(", ")}`);

  const invalidRows = rows.filter(
    (row) => row.currency !== expectedCurrency || !Number.isFinite(row.price) || row.price <= 0 || !Number.isInteger(row.stock) || row.stock < 0,
  );
  if (invalidRows.length) {
    throw new Error(`Invalid feed rows: ${invalidRows.slice(0, 20).map((row) => row.sku).join(", ")}`);
  }

  const vendorCurrencies = [...new Set(rows.map((row) => row.currency))];
  if (vendorCurrencies.length !== 1 || vendorCurrencies[0] !== expectedCurrency) {
    throw new Error(`Expected ${expectedCurrency}, got ${vendorCurrencies.join(", ") || "none"}.`);
  }

  return { rows, allCurrencies: [...allCurrencies].sort() };
}

function assertRoConfiguration({ shop, expectedCurrency, vendor, locationId }) {
  if (shop !== roShop) throw new Error(`RO sync is locked to ${roShop}; got ${shop || "none"}.`);
  if (expectedCurrency !== roCurrency) throw new Error(`RO sync is locked to ${roCurrency}; got ${expectedCurrency || "none"}.`);
  if (vendor !== roVendor) throw new Error(`RO sync is locked to vendor ${roVendor}; got ${vendor || "none"}.`);
  if (locationId !== roLocationId) throw new Error(`RO sync is locked to the configured Baneasa inventory location.`);
}

function assertExecutionFeedSource(source) {
  assertRoFeedSource(source);
}

async function readSource(source, execute) {
  if (!source) throw new Error("IT4 feed source is required via --feed or IT4_RO_STOCK_FEED_URL.");
  if (execute) assertExecutionFeedSource(source);
  if (/^https?:\/\//i.test(source)) {
    const response = await retryTransient(async () => {
      const candidate = await fetch(source, {
        headers: { "User-Agent": "aeno-ro-it4-sync/1.0" },
        redirect: "follow",
        signal: AbortSignal.timeout(requestTimeoutMs),
      });
      if (candidate.status === 429 || candidate.status >= 500) {
        await candidate.body?.cancel().catch(() => {});
        throw transientHttpError(candidate.status);
      }
      return candidate;
    });
    if (!response.ok) throw new Error(`IT4 feed request failed: HTTP ${response.status}`);
    if (execute) assertRoFeedSource(response.url);
    return response.text();
  }
  return readFile(path.resolve(root, source), "utf8");
}

async function acquireExecutionLock() {
  await mkdir(path.dirname(executionLockPath), { recursive: true });

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const handle = await open(executionLockPath, "wx");
      await handle.writeFile(`${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`, "utf8");
      return async () => {
        await handle.close().catch(() => {});
        await unlink(executionLockPath).catch((error) => {
          if (error?.code !== "ENOENT") throw error;
        });
      };
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      const lockStat = await stat(executionLockPath).catch(() => null);
      if (attempt === 0 && lockStat && Date.now() - lockStat.mtimeMs > lockStaleAfterMs) {
        await unlink(executionLockPath).catch(() => {});
        continue;
      }
      throw new Error("Another AENO RO IT4 execute run is already active.");
    }
  }

  throw new Error("Unable to acquire the AENO RO IT4 execution lock.");
}

async function requestClientCredentialsToken({ shop, clientId, clientSecret }) {
  const body = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: clientId,
    client_secret: clientSecret,
  });
  const response = await retryTransient(async () => {
    const candidate = await fetch(`https://${shop}/admin/oauth/access_token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
    if (candidate.status === 429 || candidate.status >= 500) {
      await candidate.body?.cancel().catch(() => {});
      throw transientHttpError(candidate.status);
    }
    return candidate;
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload?.access_token) {
    throw new Error(`Shopify token request failed: HTTP ${response.status}.`);
  }
  return payload.access_token;
}

async function graphql(options, query, variables) {
  const retryableRead = /\bquery\b/.test(query) && !/\bmutation\b/.test(query);
  const request = async () => {
    const candidate = await fetch(`https://${options.shop}/admin/api/${options.apiVersion}/graphql.json`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Shopify-Access-Token": options.token,
      },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
    if (retryableRead && (candidate.status === 429 || candidate.status >= 500)) {
      await candidate.body?.cancel().catch(() => {});
      throw transientHttpError(candidate.status);
    }
    return candidate;
  };
  const response = retryableRead ? await retryTransient(request) : await request();
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new Error(`Shopify HTTP ${response.status}: ${JSON.stringify(body)}`);
  if (body?.errors?.length) throw new Error(`Shopify GraphQL errors: ${JSON.stringify(body.errors)}`);
  return body.data;
}

async function readShopifyVariants(options) {
  const rows = [];
  let cursor = null;
  let shop = null;
  do {
    const data = await graphql(options, variantsQuery, { cursor, locationId: options.locationId });
    shop = data.shop;
    rows.push(...(data.productVariants?.nodes || []));
    cursor = data.productVariants?.pageInfo?.hasNextPage ? data.productVariants.pageInfo.endCursor : null;
  } while (cursor);
  return { shop, rows };
}

function availableQuantity(variant) {
  const quantities = variant.inventoryItem?.inventoryLevel?.quantities || [];
  return quantities.find((item) => item.name === "available")?.quantity ?? null;
}

function money(value) {
  return Number.parseFloat(value).toFixed(2);
}

function buildPlan(feed, shopState, options) {
  if (shopState.shop?.currencyCode !== options.expectedCurrency) {
    throw new Error(`Shopify currency is ${shopState.shop?.currencyCode}; expected ${options.expectedCurrency}.`);
  }
  const bySku = new Map();
  for (const variant of shopState.rows) {
    const sku = String(variant.sku || "").trim().toUpperCase();
    if (!sku) continue;
    if (bySku.has(sku)) throw new Error(`Duplicate Shopify SKU: ${sku}`);
    bySku.set(sku, variant);
  }

  const matched = [];
  const missingInShopify = [];
  for (const row of feed.rows) {
    const variant = bySku.get(row.sku);
    if (!variant) {
      missingInShopify.push(row);
      continue;
    }
    const currentStock = availableQuantity(variant);
    matched.push({
      sku: row.sku,
      productId: variant.product.id,
      variantId: variant.id,
      inventoryItemId: variant.inventoryItem.id,
      title: variant.product.title,
      handle: variant.product.handle,
      status: variant.product.status,
      tracked: Boolean(variant.inventoryItem.tracked),
      currentPrice: money(variant.price),
      feedPrice: row.price === null ? null : money(row.price),
      currentStock,
      feedStock: row.stock,
      priceChanged: row.price !== null && money(variant.price) !== money(row.price),
      stockChanged: currentStock !== row.stock,
    });
  }

  const feedSkus = new Set(feed.rows.map((row) => row.sku));
  const extraInShopify = shopState.rows
    .filter((variant) => {
      const sku = String(variant.sku || "").trim().toUpperCase();
      return !sku || !feedSkus.has(sku);
    })
    .map((variant) => ({
      sku: String(variant.sku || "").trim() || "<missing SKU>",
      title: variant.product.title,
      status: variant.product.status,
    }));

  return { matched, missingInShopify, extraInShopify };
}

function assertCompleteCoverage(plan, feedRowCount, phase = "preflight") {
  if (!Number.isSafeInteger(feedRowCount) || feedRowCount <= 0) {
    throw new Error(`${phase}: feed must contain at least one row.`);
  }
  if (!plan.matched.length) throw new Error(`${phase}: zero Shopify variants matched the IT4 feed.`);

  const variantIds = plan.matched.map((row) => row.variantId);
  const inventoryItemIds = plan.matched.map((row) => row.inventoryItemId);
  const duplicateVariantIds = variantIds.filter((id, index) => variantIds.indexOf(id) !== index);
  const duplicateInventoryItemIds = inventoryItemIds.filter((id, index) => inventoryItemIds.indexOf(id) !== index);

  if (duplicateVariantIds.length || duplicateInventoryItemIds.length) {
    throw new Error(`${phase}: duplicate Shopify variant or inventory identity detected.`);
  }
  if (
    plan.matched.length + plan.missingInShopify.length !== feedRowCount ||
    plan.extraInShopify.some((row) => !knownUnmappedSkus.has(row.sku))
  ) {
    throw new Error(
      `${phase}: incomplete SKU coverage (feed=${feedRowCount}, matched=${plan.matched.length}, missing=${plan.missingInShopify.length}, extra=${plan.extraInShopify.length}).`,
    );
  }
}

function assertWritableInventory(plan) {
  const missingLevels = plan.matched.filter((row) => row.stockChanged && !Number.isInteger(row.currentStock));
  if (missingLevels.length) {
    throw new Error(`Inventory level is missing at the configured Baneasa location for: ${missingLevels.map((row) => row.sku).join(", ")}`);
  }
  const untracked = plan.matched.filter((row) => row.stockChanged && !row.tracked);
  if (untracked.length) {
    throw new Error(`Inventory is not tracked for: ${untracked.map((row) => row.sku).join(", ")}`);
  }
}

function assertSameVariantIdentity(beforePlan, afterPlan, feedRowCount) {
  assertCompleteCoverage(afterPlan, feedRowCount, "post-sync verification");
  if (beforePlan.matched.length !== afterPlan.matched.length) {
    throw new Error("post-sync verification: matched catalog changed.");
  }
  const before = new Map(beforePlan.matched.map((row) => [row.sku, `${row.variantId}|${row.inventoryItemId}`]));
  const pricesBefore = new Map(beforePlan.matched.map((row) => [row.sku, row.currentPrice]));
  for (const row of afterPlan.matched) {
    if (before.get(row.sku) !== `${row.variantId}|${row.inventoryItemId}`) {
      throw new Error(`post-sync verification: Shopify identity changed for ${row.sku}.`);
    }
    if (pricesBefore.get(row.sku) !== row.currentPrice) {
      throw new Error(`post-sync verification: price changed for ${row.sku}; inventory-only sync must not change prices.`);
    }
  }
}

function assertPreservedFields(beforeState, afterState) {
  if (beforeState.rows.length !== afterState.rows.length) throw new Error("RO catalog count changed during sync.");
  const byId = new Map(beforeState.rows.map((row) => [row.id, row]));
  const protectedState = (row) => ({ sku: row.sku, price: money(row.price), product: row.product,
    otherLocations: (row.inventoryItem.inventoryLevels?.nodes || [])
      .filter((level) => level.location.id !== roLocationId)
      .map((level) => ({ id: level.location.id, quantities: [...level.quantities].sort((a, b) => a.name.localeCompare(b.name)) }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  });
  for (const row of [...beforeState.rows, ...afterState.rows]) {
    if (row.inventoryItem.inventoryLevels?.pageInfo.hasNextPage) throw new Error("RO warehouse snapshot is incomplete.");
  }
  for (const row of afterState.rows) {
    const previous = byId.get(row.id);
    if (!previous || previous.inventoryItem.id !== row.inventoryItem.id ||
        JSON.stringify(protectedState(previous)) !== JSON.stringify(protectedState(row))) {
      throw new Error(`Protected RO product, price or non-target warehouse changed: ${row.sku}`);
    }
  }
}

async function updateInventory(rows, options) {
  const changes = rows.filter((item) => item.stockChanged);
  if (!changes.length) return 0;

  const data = await graphql(options, inventorySetQuantitiesMutation, {
    idempotencyKey: randomUUID(),
    input: {
      name: "available",
      reason: "correction",
      referenceDocumentUri: "it4://aeno-ro/inventory-only",
      quantities: changes.map((item) => ({
        inventoryItemId: item.inventoryItemId,
        locationId: options.locationId,
        quantity: item.feedStock,
        changeFromQuantity: item.currentStock,
      })),
    },
  });
  const errors = data.inventorySetQuantities?.userErrors || [];
  if (errors.length) throw new Error(`Inventory update failed: ${JSON.stringify(errors)}`);
  return changes.length;
}

function csvCell(value) {
  const text = value === null || value === undefined ? "" : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function reportCsv(rows) {
  const headers = ["sku", "title", "handle", "status", "currentPrice", "feedPrice", "currentStock", "feedStock", "priceChanged", "stockChanged"];
  return `${headers.join(",")}\n${rows.map((row) => headers.map((key) => csvCell(row[key])).join(",")).join("\n")}\n`;
}

function summaryMarkdown(summary) {
  return `# AENO RO IT4 sync\n\n- Mode: ${summary.mode}\n- Store: ${summary.shop}\n- Currency: ${summary.currency}\n- Location: ${summary.location}\n- Feed rows: ${summary.feedRows}\n- Matched Shopify variants: ${summary.matched}\n- Missing in Shopify: ${summary.missingInShopify}\n- Shopify variants outside feed (unchanged): ${summary.extraInShopify}\n- Price changes: ${summary.priceChanges}\n- Inventory changes: ${summary.stockChanges}\n- Prices updated: ${summary.pricesUpdated}\n- Inventory rows updated: ${summary.inventoryUpdated}\n- Verification: ${summary.verification}\n`;
}

async function writeReports(outDir, plan, summary) {
  await mkdir(outDir, { recursive: true });
  await Promise.all([
    writeFile(path.join(outDir, "aeno-ro-it4-plan.json"), `${JSON.stringify(plan, null, 2)}\n`, "utf8"),
    writeFile(path.join(outDir, "aeno-ro-it4-plan.csv"), reportCsv(plan.matched), "utf8"),
    writeFile(path.join(outDir, "aeno-ro-it4-summary.json"), `${JSON.stringify(summary, null, 2)}\n`, "utf8"),
    writeFile(path.join(outDir, "aeno-ro-it4-summary.md"), summaryMarkdown(summary), "utf8"),
    writeFile(path.join(outDir, "aeno-ro-it4-last-run.json"), `${JSON.stringify(summary, null, 2)}\n`, "utf8"),
  ]);
}

async function writeFailureReport(outDir, execute, error) {
  const report = {
    generatedAt: new Date().toISOString(),
    status: "FAIL",
    mode: execute ? "execute" : "dry-run",
    shop: roShop,
    currency: roCurrency,
    location: roLocationId,
    verification: "FAIL",
    error: String(error?.message || error || "Unknown error").slice(0, 2000),
  };
  await mkdir(outDir, { recursive: true });
  await Promise.all([
    writeFile(path.join(outDir, "aeno-ro-it4-failure.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8"),
    writeFile(path.join(outDir, "aeno-ro-it4-last-run.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8"),
  ]);
}

function usage() {
  return [
    "Dry run:",
    "  node scripts/it4-aeno-ro-inventory-sync.mjs --feed <url-or-file>",
    "",
    "Execute:",
    "  node scripts/it4-aeno-ro-inventory-sync.mjs --feed <url-or-file> --execute true --confirm AENO_RO_INVENTORY_ONLY",
    "",
    "Pilot one inventory SKU:",
    "  node scripts/it4-aeno-ro-inventory-sync.mjs --feed <url-or-file> --execute true --sku <SKU> --confirm AENO_RO_INVENTORY_PILOT",
    "",
    "Credentials:",
    "  SHOPIFY_ADMIN_API_TOKEN",
    "  or SHOPIFY_CLIENT_ID + SHOPIFY_CLIENT_SECRET",
  ].join("\n");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage());
    return;
  }

  const options = {
    shop: normalizeShop(args.shop || process.env.SHOPIFY_SHOP || roShop),
    apiVersion: String(args.apiVersion || process.env.SHOPIFY_API_VERSION || "2026-07"),
    locationId: String(args.locationId || process.env.SHOPIFY_LOCATION_ID || roLocationId),
    expectedCurrency: String(args.expectedCurrency || process.env.EXPECTED_SHOPIFY_CURRENCY || roCurrency).toUpperCase(),
    vendor: String(args.vendor || roVendor).toUpperCase(),
    token: String(process.env.SHOPIFY_ADMIN_API_TOKEN || process.env.SHOPIFY_ADMIN_ACCESS_TOKEN || ""),
    clientId: String(process.env.SHOPIFY_CLIENT_ID || ""),
    clientSecret: String(process.env.SHOPIFY_CLIENT_SECRET || ""),
  };
  const feedSource = String(args.feed || process.env.IT4_RO_STOCK_FEED_URL || "");
  const outDir = path.resolve(root, args.outDir || defaultOutDir);
  const execute = boolValue(args.execute, false);
  const pilotSku = normalizeSku(args.sku);
  let releaseExecutionLock = async () => {};

  try {
    assertRoConfiguration(options);
    if (options.clientId !== "680087ed6b31c7fd6723f987e1e04732") throw new Error("RO sync requires the verified AENO RO IT4 Sync client.");
    if (args.retailMode) {
      if (args.execute || (args.retailMode!=="Preview" && args.confirm!=="AENO_RO_XML_RETAIL")) throw Error("RO price mode not confirmed");
      if (args.retailMode!=="Preview") releaseExecutionLock=await acquireExecutionLock();
      options.token=await requestClientCredentialsToken(options);
      let source=null;
      if(args.retailMode!=="Rollback"){
        let payload="";
        for await(const chunk of process.stdin){payload+=chunk.toString("utf8");if(payload.length>4000000)throw Error("oversize price input");}
        source=JSON.parse(payload.replace(/^\uFEFF/,""));
      }
      const summary=await runRetail({mode:args.retailMode,sku:args.sku,snapshot:args.snapshot,outRoot:outDir,
        api:(query,variables)=>graphql(options,query,variables),source,expectCurrent:args.expectCurrent,expectTarget:args.expectTarget});
      console.log(JSON.stringify(summary));
      if(summary.errors)process.exitCode=2;
      return;
    }
    if (execute && pilotSku && args.confirm !== "AENO_RO_INVENTORY_PILOT") {
      throw new Error("RO inventory pilot refused: pass --execute true --sku <SKU> --confirm AENO_RO_INVENTORY_PILOT.");
    }
    if (execute && !pilotSku && args.confirm !== "AENO_RO_INVENTORY_ONLY") {
      throw new Error("Real inventory-only sync refused: pass --execute true --confirm AENO_RO_INVENTORY_ONLY.");
    }
    if (execute) releaseExecutionLock = await acquireExecutionLock();

    const feed = parseRoStockFeed(await readSource(feedSource, execute));
    if (!options.token && options.clientId && options.clientSecret) {
      options.token = await requestClientCredentialsToken(options);
    }
    if (!options.token) throw new Error("Shopify API credentials are required for dry-run comparison.");

    const beforeState = await readShopifyVariants(options);
    assertPreservedFields(beforeState, beforeState);
    if (beforeState.shop.primaryDomain?.host !== "aeno.ro") {
      throw new Error("Inventory-only sync is locked to the aeno.ro primary domain.");
    }
    const plan = buildPlan(feed, beforeState, options);
    assertCompleteCoverage(plan, feed.rows.length, "preflight");
    assertWritableInventory(plan);
    const selectedRows = pilotSku ? plan.matched.filter((row) => row.sku === pilotSku) : plan.matched;
    if (pilotSku && selectedRows.length !== 1) throw new Error(`RO inventory pilot SKU not matched exactly once: ${pilotSku}.`);

    const summary = {
      generatedAt: new Date().toISOString(),
      status: "PASS",
      mode: execute ? (pilotSku ? "execute-pilot" : "execute") : "dry-run",
      scope: "inventory-only",
      shop: options.shop,
      currency: beforeState.shop.currencyCode,
      location: options.locationId,
      feedRows: feed.rows.length,
      matched: plan.matched.length,
      totalVariants: beforeState.rows.length,
      knownUnmappedShopifySkus: plan.extraInShopify.map((row) => row.sku),
      sourceBlankStockRows: feed.rows.filter((row) => row.blankStock).length,
      missingInShopify: plan.missingInShopify.length,
      extraInShopify: plan.extraInShopify.length,
      priceChanges: plan.matched.filter((row) => row.priceChanged).length,
      stockChanges: plan.matched.filter((row) => row.stockChanged).length,
      selectedSku: pilotSku || null,
      selectedStockChanges: selectedRows.filter((row) => row.stockChanged).length,
      pricesUpdated: 0,
      inventoryUpdated: 0,
      verification: execute ? "pending" : "preflight-pass",
    };

    if (execute) {
      const runDir = path.join(outDir, "runs", `${Date.now()}-${randomUUID()}`);
      await writeReports(runDir, plan, summary);
      await writeFile(path.join(runDir, "shopify-before.json"), `${JSON.stringify(beforeState, null, 2)}\n`, "utf8");
      await writeFile(path.join(runDir, "feed-normalized.json"), `${JSON.stringify(feed.rows, null, 2)}\n`, "utf8");
      summary.inventoryUpdated = await updateInventory(selectedRows, options);
      const afterState = await readShopifyVariants(options);
      assertPreservedFields(beforeState, afterState);
      const afterPlan = buildPlan(feed, afterState, options);
      assertSameVariantIdentity(plan, afterPlan, feed.rows.length);
      const remaining = afterPlan.matched.filter((row) => (!pilotSku || row.sku === pilotSku) && row.stockChanged);
      if (remaining.length) {
        throw new Error(`Post-sync verification failed for: ${remaining.map((row) => row.sku).join(", ")}`);
      }
      summary.verification = "PASS";
      await writeReports(runDir, plan, summary);
    }

    await writeReports(outDir, plan, summary);
    console.log(`AENO RO IT4 ${summary.mode} completed`);
    console.log(`Feed: ${summary.feedRows}; matched: ${summary.matched}; missing: ${summary.missingInShopify}`);
    console.log(`Price differences (NOT applied): ${summary.priceChanges}; stock changes: ${summary.stockChanges}`);
    console.log(`Feed-only SKU skipped: ${plan.missingInShopify.map((row) => row.sku).join(", ") || "none"}`);
    console.log(`Known unmapped Shopify SKU unchanged: ${plan.extraInShopify.map((row) => row.sku).join(", ") || "none"}`);
    console.log(`Verification: ${summary.verification}`);
    console.log(`Output: ${path.relative(root, outDir)}`);
  } catch (error) {
    if(args.retailMode) throw new Error("RO retail phase failed: "+String(error.message||"unknown").replace(/https?:\/\/\S+/gi,"[url]").slice(0,200));
    await writeFailureReport(outDir, execute, error).catch(() => {});
    throw error;
  } finally {
    await releaseExecutionLock();
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath === scriptPath) {
  main().catch((error) => {
    console.error(error.message || error);
    process.exitCode = 1;
  });
}

export {
  acquireExecutionLock,
  graphql,
  readShopifyVariants,
  requestClientCredentialsToken,
  assertPreservedFields,
  buildPlan,
  assertCompleteCoverage,
  assertExecutionFeedSource,
  assertFeedDocument,
  assertSameVariantIdentity,
  assertRoConfiguration,
  assertWritableInventory,
  parseFeed,
  strictNonNegativeInteger,
  strictPositiveMoney,
};
