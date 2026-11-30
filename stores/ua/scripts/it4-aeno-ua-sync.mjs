import { appendFile, mkdir, open, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fetchUaFeed } from "./it4-aeno-ua-feed.mjs";
import { assertUaCoverage, buildUaPlan, hasManualPromoTag, money, normalizeSku } from "./it4-aeno-ua-plan.mjs";
import { retryTransient, transientHttpError } from "./aeno-ua-retry.mjs";

const scriptPath = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(scriptPath), "..");
const defaultOutDir = path.join(root, "data", "it4", "ua-sync");
const expected = Object.freeze({
  shop: "mkkvy1-mg.myshopify.com",
  primaryDomain: "aeno.ua",
  currency: "UAH",
  vendor: "AENO",
  locationId: "gid://shopify/Location/83305463882",
});
const requestTimeoutMs = 60_000;
const lockStaleAfterMs = 25 * 60 * 1000;

const variantsQuery = `#graphql
query AenoUaVariants($cursor: String, $locationId: ID!) {
  shop { name currencyCode primaryDomain { host url } }
  productVariants(first: 100, after: $cursor, query: "vendor:AENO") {
    pageInfo { hasNextPage endCursor }
    nodes {
      id sku price compareAtPrice barcode
      inventoryItem {
        id tracked
        measurement { weight { value unit } }
        inventoryLevel(locationId: $locationId) { quantities(names: ["available"]) { name quantity } }
        inventoryLevels(first: 20) {
          pageInfo { hasNextPage }
          nodes { location { id } quantities(names: ["available", "on_hand", "committed"]) { name quantity } }
        }
      }
      product { id title handle status vendor tags }
    }
  }
}`;

const oneVariantQuery = `#graphql
query AenoUaVariant($id: ID!, $locationId: ID!) {
  productVariant(id: $id) {
    id sku price compareAtPrice barcode
    inventoryItem {
      id tracked
      measurement { weight { value unit } }
      inventoryLevel(locationId: $locationId) { quantities(names: ["available"]) { name quantity } }
    }
    product { id title handle status vendor tags }
  }
}`;

const priceMutation = `#graphql
mutation AenoUaPrice($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
  productVariantsBulkUpdate(productId: $productId, variants: $variants) {
    productVariants { id sku price compareAtPrice }
    userErrors { code field message }
  }
}`;

const inventoryMutation = `#graphql
mutation AenoUaInventory($input: InventorySetQuantitiesInput!, $idempotencyKey: String!) {
  inventorySetQuantities(input: $input) @idempotent(key: $idempotencyKey) {
    inventoryAdjustmentGroup { createdAt reason changes { name delta } }
    userErrors { code field message }
  }
}`;

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (!item.startsWith("--")) continue;
    const equal = item.indexOf("=");
    const rawKey = equal < 0 ? item.slice(2) : item.slice(2, equal);
    const key = rawKey.replace(/-([a-z])/g, (_, char) => char.toUpperCase());
    if (equal >= 0) {
      args[key] = item.slice(equal + 1);
    } else if (argv[index + 1] && !argv[index + 1].startsWith("--")) {
      args[key] = argv[index + 1];
      index += 1;
    } else {
      args[key] = "true";
    }
  }
  return args;
}

function bool(value) {
  return ["1", "true", "yes", "on"].includes(String(value || "").toLowerCase());
}

function setFromCsv(value) {
  return new Set(String(value || "").split(",").map(normalizeSku).filter(Boolean));
}

function sanitizeError(error) {
  return String(error?.message || error || "unknown")
    .replace(/https?:\/\/\S+/gi, "[url]")
    .replace(/(token|secret|password|username)\s*[:=]\s*\S+/gi, "$1=[redacted]")
    .slice(0, 2000);
}

async function retryableFetch(url, init, { retryRead = false } = {}) {
  const operation = async () => {
    const response = await fetch(url, { ...init, signal: AbortSignal.timeout(requestTimeoutMs) });
    if (retryRead && (response.status === 429 || response.status >= 500)) {
      await response.body?.cancel().catch(() => {});
      throw transientHttpError(response.status);
    }
    return response;
  };
  return retryRead ? retryTransient(operation) : operation();
}

async function requestToken(options) {
  if (options.token) return options.token;
  if (!options.clientId || !options.clientSecret) throw new Error("UA-Shopify-credentials-missing");
  if (options.expectedClientId && options.clientId !== options.expectedClientId) throw new Error("wrong-UA-Shopify-client-id");
  const response = await retryableFetch(`https://${expected.shop}/admin/oauth/access_token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: options.clientId, client_secret: options.clientSecret }),
  }, { retryRead: true });
  const body = await response.json().catch(() => null);
  if (!response.ok || !body?.access_token) throw new Error(`UA-Shopify-token-refused:${response.status}`);
  return body.access_token;
}

async function graphql(options, query, variables) {
  const isRead = /\bquery\b/.test(query) && !/\bmutation\b/.test(query);
  const response = await retryableFetch(`https://${expected.shop}/admin/api/${options.apiVersion}/graphql.json`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": options.token },
    body: JSON.stringify({ query, variables }),
  }, { retryRead: isRead });
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new Error(`UA-Shopify-HTTP-${response.status}`);
  if (body?.errors?.length) throw new Error(`UA-Shopify-GraphQL:${JSON.stringify(body.errors).slice(0, 1000)}`);
  return body.data;
}

async function discountGuard(options) {
  let cursor = null;
  do {
    const data = await graphql(options, `#graphql
      query AenoUaActiveDiscounts($cursor: String) {
        discountNodes(first: 50, after: $cursor, query: "status:active") {
          pageInfo { hasNextPage endCursor }
          nodes {
            discount {
              __typename
              ... on DiscountCodeBasic { customerGets { items { __typename } } }
            }
          }
        }
      }`, { cursor });
    const page = data?.discountNodes;
    if (!page?.nodes || (page.pageInfo.hasNextPage && (!page.pageInfo.endCursor || page.pageInfo.endCursor === cursor))) {
      throw new Error("invalid-UA-discount-pagination");
    }
    if (page.nodes.some((node) => node.discount?.__typename !== "DiscountCodeBasic" ||
        node.discount.customerGets?.items?.__typename !== "AllDiscountItems")) {
      return "review-active-targeted-or-automatic-discount";
    }
    cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (cursor);
  return null;
}

function available(variant) {
  return variant.inventoryItem?.inventoryLevel?.quantities?.find((row) => row.name === "available")?.quantity ?? null;
}

function normalizeVariant(variant) {
  return {
    id: variant.id,
    sku: normalizeSku(variant.sku),
    price: money(variant.price),
    compareAtPrice: variant.compareAtPrice == null ? null : money(variant.compareAtPrice),
    barcode: variant.barcode,
    weight: variant.inventoryItem?.measurement?.weight?.value ?? null,
    weightUnit: variant.inventoryItem?.measurement?.weight?.unit ?? null,
    inventoryItemId: variant.inventoryItem?.id,
    tracked: Boolean(variant.inventoryItem?.tracked),
    available: available(variant),
    otherLocations: (variant.inventoryItem?.inventoryLevels?.nodes || [])
      .filter((level) => level.location.id !== expected.locationId)
      .map((level) => ({ id: level.location.id, quantities: [...level.quantities].sort((a, b) => a.name.localeCompare(b.name)) }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    product: variant.product,
  };
}

async function readCatalog(options) {
  const variants = [];
  let cursor = null;
  let shop = null;
  do {
    const data = await graphql(options, variantsQuery, { cursor, locationId: expected.locationId });
    shop = data?.shop;
    const page = data?.productVariants;
    if (!page?.nodes || (page.pageInfo.hasNextPage && (!page.pageInfo.endCursor || page.pageInfo.endCursor === cursor))) {
      throw new Error("invalid-UA-catalog-pagination");
    }
    for (const raw of page.nodes) {
      if (raw.inventoryItem?.inventoryLevels?.pageInfo?.hasNextPage) throw new Error(`UA-location-snapshot-incomplete:${raw.sku}`);
      variants.push(normalizeVariant(raw));
    }
    cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (cursor);
  if (shop?.currencyCode !== expected.currency || shop?.primaryDomain?.host !== expected.primaryDomain) {
    throw new Error(`wrong-UA-store-identity:${shop?.primaryDomain?.host || "none"}/${shop?.currencyCode || "none"}`);
  }
  return { shop, variants };
}

async function readOne(options, id) {
  const raw = (await graphql(options, oneVariantQuery, { id, locationId: expected.locationId }))?.productVariant;
  if (!raw) throw new Error("UA-variant-readback-missing");
  return normalizeVariant({ ...raw, inventoryItem: { ...raw.inventoryItem, inventoryLevels: { pageInfo: { hasNextPage: false }, nodes: [] } } });
}

function protectedShape(row) {
  return {
    id: row.id,
    sku: row.sku,
    compareAtPrice: row.compareAtPrice,
    barcode: row.barcode,
    weight: row.weight,
    weightUnit: row.weightUnit,
    inventoryItemId: row.inventoryItemId,
    tracked: row.tracked,
    otherLocations: row.otherLocations,
    product: row.product,
  };
}

function assertCatalogPreserved(before, after) {
  if (before.variants.length !== after.variants.length) throw new Error("UA-catalog-count-changed");
  const byId = new Map(before.variants.map((row) => [row.id, row]));
  for (const row of after.variants) {
    const old = byId.get(row.id);
    if (!old || JSON.stringify(protectedShape(old)) !== JSON.stringify(protectedShape(row))) {
      throw new Error(`UA-protected-fields-changed:${row.sku}`);
    }
  }
}

async function acquireLock(outDir) {
  const lockPath = path.join(outDir, ".execute.lock");
  await mkdir(outDir, { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const handle = await open(lockPath, "wx");
      await handle.writeFile(`${JSON.stringify({ pid: process.pid, at: new Date().toISOString() })}\n`);
      return async () => {
        await handle.close().catch(() => {});
        await unlink(lockPath).catch((error) => { if (error?.code !== "ENOENT") throw error; });
      };
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      const info = await stat(lockPath).catch(() => null);
      if (attempt === 0 && info && Date.now() - info.mtimeMs > lockStaleAfterMs) {
        await unlink(lockPath).catch(() => {});
        continue;
      }
      throw new Error("another-UA-execute-run-is-active");
    }
  }
  throw new Error("UA-execute-lock-unavailable");
}

async function setPrice(options, row, target) {
  const current = await readOne(options, row.variantId);
  if (current.sku !== row.sku || current.product.id !== row.productId || current.price !== row.price.current ||
      current.compareAtPrice !== row.price.compareAt || hasManualPromoTag(current.product.tags)) {
    throw new Error("UA-price-changed-before-write-or-protected");
  }
  const result = (await graphql(options, priceMutation, {
    productId: row.productId,
    variants: [{ id: row.variantId, price: target }],
  }))?.productVariantsBulkUpdate;
  if (!result || result.userErrors?.length || result.productVariants?.length !== 1) {
    throw new Error(`UA-price-rejected:${result?.userErrors?.[0]?.code || "response"}`);
  }
  const written = result.productVariants[0];
  if (written.id !== row.variantId || money(written.price) !== target ||
      (written.compareAtPrice == null ? null : money(written.compareAtPrice)) !== row.price.compareAt) {
    throw new Error("UA-price-write-unverified");
  }
}

async function setInventory(options, row, target) {
  const result = (await graphql(options, inventoryMutation, {
    idempotencyKey: randomUUID(),
    input: {
      name: "available",
      reason: "correction",
      referenceDocumentUri: "it4://aeno-ua/price-and-stock",
      quantities: [{
        inventoryItemId: row.inventoryItemId,
        locationId: expected.locationId,
        quantity: target,
        changeFromQuantity: row.inventory.current,
      }],
    },
  }))?.inventorySetQuantities;
  if (!result || result.userErrors?.length) throw new Error(`UA-inventory-rejected:${result?.userErrors?.[0]?.code || "response"}`);
}

function csvCell(value) {
  const text = value == null ? "" : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function planCsv(plan) {
  const headers = ["sku", "title", "currentPrice", "feedPrice", "priceStatus", "priceReason", "currentStock", "feedStock", "inventoryStatus", "inventoryReason"];
  const rows = plan.rows.map((row) => ({
    sku: row.sku, title: row.title, currentPrice: row.price.current, feedPrice: row.price.target,
    priceStatus: row.price.status, priceReason: row.price.reason, currentStock: row.inventory.current,
    feedStock: row.inventory.target, inventoryStatus: row.inventory.status, inventoryReason: row.inventory.reason,
  }));
  return `${headers.join(",")}\n${rows.map((row) => headers.map((key) => csvCell(row[key])).join(",")).join("\n")}\n`;
}

async function writePlan(outDir, plan, summary) {
  await mkdir(outDir, { recursive: true });
  await Promise.all([
    writeFile(path.join(outDir, "aeno-ua-it4-plan.json"), `${JSON.stringify(plan, null, 2)}\n`),
    writeFile(path.join(outDir, "aeno-ua-it4-plan.csv"), planCsv(plan)),
    writeFile(path.join(outDir, "aeno-ua-it4-summary.json"), `${JSON.stringify(summary, null, 2)}\n`),
  ]);
}

function summarize(mode, feed, catalog, plan, priceGate = null) {
  const count = (scope, status) => plan.rows.filter((row) => row[scope].status === status).length;
  return {
    generatedAt: new Date().toISOString(),
    status: "PASS",
    mode,
    store: expected.shop,
    domain: expected.primaryDomain,
    currency: expected.currency,
    locationId: expected.locationId,
    feedRows: feed.rows.length,
    variants: catalog.variants.length,
    matched: plan.rows.length,
    missingInShopify: plan.missingInShopify.length,
    extraInShopify: plan.extraInShopify.length,
    prices: { update: count("price", "update"), equal: count("price", "equal"), protected: count("price", "protected"), held: count("price", "held"), guarded: count("price", "guarded"), skipped: count("price", "skip") },
    inventory: { update: count("inventory", "update"), equal: count("inventory", "equal"), skipped: count("inventory", "skip"), errors: count("inventory", "error") },
    writtenPrices: 0,
    writtenInventory: 0,
    errors: 0,
    priceGate,
    bulkPriceHold: Boolean(priceGate),
    verification: mode === "dry-run" ? "preflight-pass" : "pending",
  };
}

async function executePlan(options, mode, feed, catalog, plan, summary, outDir) {
  const runDir = path.join(outDir, "runs", `${Date.now()}-${randomUUID()}`);
  await mkdir(runDir, { recursive: true });
  await writeFile(path.join(runDir, "snapshot.json"), `${JSON.stringify({ store: expected.shop, locationId: expected.locationId, mode, feedAt: feed.at, catalog, plan }, null, 2)}\n`, { flag: "wx" });
  const priceReceipts = path.join(runDir, "price-receipts.jsonl");
  const inventoryReceipts = path.join(runDir, "inventory-receipts.jsonl");
  await writeFile(priceReceipts, "", { flag: "wx" });
  await writeFile(inventoryReceipts, "", { flag: "wx" });

  for (const row of plan.rows.filter((item) => item.price.status === "update")) {
    try {
      await setPrice(options, row, row.price.target);
      await appendFile(priceReceipts, `${JSON.stringify({ sku: row.sku, variantId: row.variantId, before: row.price.current, after: row.price.target })}\n`);
      row.price.status = "written";
      summary.writtenPrices += 1;
    } catch (error) {
      row.price.status = "error";
      row.price.reason = sanitizeError(error);
      summary.errors += 1;
    }
  }

  for (const row of plan.rows.filter((item) => item.inventory.status === "update")) {
    try {
      await setInventory(options, row, row.inventory.target);
      await appendFile(inventoryReceipts, `${JSON.stringify({ sku: row.sku, inventoryItemId: row.inventoryItemId, before: row.inventory.current, after: row.inventory.target })}\n`);
      row.inventory.status = "written";
      summary.writtenInventory += 1;
    } catch (error) {
      row.inventory.status = "error";
      row.inventory.reason = sanitizeError(error);
      summary.errors += 1;
    }
  }

  const after = await readCatalog(options);
  assertCatalogPreserved(catalog, after);
  const bySku = new Map(after.variants.map((row) => [row.sku, row]));
  for (const row of plan.rows) {
    const actual = bySku.get(row.sku);
    if (!actual) {
      summary.errors += 1;
      continue;
    }
    const priceExpected = ["written", "equal"].includes(row.price.status) ? row.price.target : row.price.current;
    const stockExpected = ["written", "equal"].includes(row.inventory.status) ? row.inventory.target : row.inventory.current;
    if (actual.price !== priceExpected) {
      row.price.status = "error";
      row.price.reason = "post-read-price-mismatch";
      summary.errors += 1;
    }
    if (actual.available !== stockExpected) {
      row.inventory.status = "error";
      row.inventory.reason = "post-read-inventory-mismatch";
      summary.errors += 1;
    }
  }
  summary.status = summary.errors ? "PARTIAL" : summary.bulkPriceHold ? "PRICES_HELD" : "PASS";
  summary.verification = summary.errors ? "FAIL" : "PASS";
  summary.runDir = runDir;
  await writePlan(runDir, plan, summary);
  await writeFile(path.join(runDir, "shopify-after.json"), `${JSON.stringify(after, null, 2)}\n`);
  return runDir;
}

async function rollbackPrices(options, snapshotPath, outDir) {
  if (!snapshotPath || path.basename(snapshotPath) !== "snapshot.json") throw new Error("UA-rollback-requires-snapshot-json");
  const snapshot = JSON.parse(await readFile(snapshotPath, "utf8"));
  if (snapshot.store !== expected.shop || snapshot.locationId !== expected.locationId) throw new Error("wrong-UA-rollback-snapshot");
  const receiptPath = path.join(path.dirname(snapshotPath), "price-receipts.jsonl");
  const raw = await readFile(receiptPath, "utf8");
  const receipts = raw.trim() ? raw.trim().split(/\r?\n/).map((line) => JSON.parse(line)) : [];
  const catalog = await readCatalog(options);
  const byId = new Map(catalog.variants.map((row) => [row.id, row]));
  const runDir = path.join(outDir, "rollbacks", `${Date.now()}-${randomUUID()}`);
  await mkdir(runDir, { recursive: true });
  const result = [];
  for (const receipt of receipts) {
    const current = byId.get(receipt.variantId);
    const original = snapshot.plan.rows.find((row) => row.variantId === receipt.variantId);
    if (!current || !original || current.sku !== receipt.sku || current.compareAtPrice !== original.price.compareAt ||
        ![receipt.before, receipt.after].includes(current.price)) {
      result.push({ ...receipt, status: "error", reason: "rollback-conflict" });
      continue;
    }
    if (current.price === receipt.before) {
      result.push({ ...receipt, status: "equal" });
      continue;
    }
    const row = { ...original, price: { ...original.price, current: receipt.after } };
    try {
      await setPrice(options, row, receipt.before);
      result.push({ ...receipt, status: "restored" });
    } catch (error) {
      result.push({ ...receipt, status: "error", reason: sanitizeError(error) });
    }
  }
  const summary = { store: expected.shop, mode: "rollback-prices", total: result.length, restored: result.filter((row) => row.status === "restored").length, errors: result.filter((row) => row.status === "error").length, runDir };
  await writeFile(path.join(runDir, "result.json"), `${JSON.stringify({ summary, rows: result }, null, 2)}\n`, { flag: "wx" });
  return summary;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const mode = String(args.mode || "dry-run");
  if (!new Set(["dry-run", "pilot", "full", "rollback-prices"]).has(mode)) throw new Error("invalid-UA-mode");
  const execute = bool(args.execute);
  const selectedSkus = setFromCsv(args.skus);
  const allowLargePriceSkus = setFromCsv(args.allowLargePriceSkus);
  const outDir = path.resolve(root, args.outDir || defaultOutDir);
  if (mode === "dry-run" && execute) throw new Error("dry-run-cannot-execute");
  if (mode === "pilot" && (!execute || !selectedSkus.size || args.confirm !== "AENO_UA_PILOT")) throw new Error("UA-pilot-not-confirmed");
  if (mode === "full" && (!execute || args.confirm !== "AENO_UA_FULL")) throw new Error("UA-full-not-confirmed");
  if (mode === "rollback-prices" && (!execute || args.confirm !== "AENO_UA_ROLLBACK")) throw new Error("UA-rollback-not-confirmed");

  const options = {
    apiVersion: String(process.env.SHOPIFY_API_VERSION || "2026-07"),
    token: String(process.env.SHOPIFY_ADMIN_API_TOKEN || ""),
    clientId: String(process.env.SHOPIFY_CLIENT_ID || ""),
    clientSecret: String(process.env.SHOPIFY_CLIENT_SECRET || ""),
    expectedClientId: String(process.env.AENO_UA_EXPECTED_CLIENT_ID || ""),
  };
  let release = async () => {};
  try {
    if (execute) release = await acquireLock(outDir);
    options.token = await requestToken(options);
    if (mode === "rollback-prices") {
      const result = await rollbackPrices(options, path.resolve(args.snapshot || ""), outDir);
      console.log(JSON.stringify(result));
      if (result.errors) process.exitCode = 2;
      return;
    }
    const feedUrl = String(process.env.IT4_UA_FEED_URL || "");
    if (!feedUrl) throw new Error("IT4_UA_FEED_URL-is-required");
    const feed = await fetchUaFeed(feedUrl);
    const catalog = await readCatalog(options);
    assertCatalogPreserved(catalog, catalog);
    let plan = buildUaPlan(feed.rows, catalog.variants, { allowLargePriceSkus });
    assertUaCoverage(plan, feed.rows.length);
    if (mode === "pilot") {
      plan = { ...plan, rows: plan.rows.filter((row) => selectedSkus.has(row.sku)) };
      if (plan.rows.length !== selectedSkus.size) throw new Error("UA-pilot-SKU-not-matched-exactly");
    }
    let priceGate = null;
    try {
      priceGate = await discountGuard(options);
    } catch {
      priceGate = "discount-check-unavailable";
    }
    const gatedRows = plan.rows.filter((row) => row.price.status === "update");
    if (mode === "pilot" && priceGate && gatedRows.length) throw new Error(`UA-pilot-price-gate:${priceGate}`);
    if (priceGate) {
      for (const row of gatedRows) {
        row.price.status = "held";
        row.price.reason = priceGate;
      }
    }
    const summary = summarize(mode, feed, catalog, plan, priceGate);
    await writePlan(outDir, plan, summary);
    if (execute) await executePlan(options, mode, feed, catalog, plan, summary, outDir);
    await writePlan(outDir, plan, summary);
    console.log(JSON.stringify(summary));
    if (summary.errors || summary.status === "PRICES_HELD") process.exitCode = 2;
  } catch (error) {
    const failure = { generatedAt: new Date().toISOString(), status: "FAIL", mode, store: expected.shop, error: sanitizeError(error) };
    await mkdir(outDir, { recursive: true }).catch(() => {});
    await writeFile(path.join(outDir, "aeno-ua-it4-failure.json"), `${JSON.stringify(failure, null, 2)}\n`).catch(() => {});
    throw error;
  } finally {
    await release();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  main().catch((error) => {
    console.error(sanitizeError(error));
    process.exitCode = 1;
  });
}

export { acquireLock, assertCatalogPreserved, discountGuard, expected, parseArgs, protectedShape, sanitizeError };
