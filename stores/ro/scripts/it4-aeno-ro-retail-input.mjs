import { retryTransient, transientHttpError } from "./aeno-ro-retry.mjs";

const requestTimeoutMs = 60_000;

function decodeXml(value = "") {
  return String(value)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#([0-9]+);/g, (_, number) => String.fromCodePoint(Number.parseInt(number, 10)))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
}

function tagValue(block, tagName) {
  const match = String(block).match(new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}>`, "i"));
  return decodeXml(match?.[1] || "");
}

function assertRetailSource(source) {
  const url = new URL(source);
  if (url.protocol !== "https:" || url.hostname !== "services.it4profit.com" || url.port) throw new Error("wrong-retail-source");
  if (url.username || url.password || url.pathname !== "/product/en/705/PriceAvail.xml" || url.hash) {
    throw new Error("wrong-retail-source");
  }
  return url;
}

function parseRetailXml(xml) {
  const source = String(xml || "");
  const blocks = [...source.matchAll(/<PRICE\b[^>]*>([\s\S]*?)<\/PRICE>/gi)].map((match) => match[1]);
  const openCount = source.match(/<PRICE\b/gi)?.length || 0;
  if (!/<CONTENT\b[^>]*>[\s\S]*<PRICES\b[^>]*>[\s\S]*<\/PRICES>[\s\S]*<\/CONTENT>\s*$/i.test(source) ||
      !blocks.length || blocks.length !== openCount) throw new Error("invalid-retail-xml");
  const rows = [], seen = new Set();
  for (const block of blocks) {
    if (tagValue(block, "VENDOR_NAME").toUpperCase() !== "AENO") continue;
    const sku = tagValue(block, "WIC").toUpperCase();
    const money = tagValue(block, "RETAIL_PRICE");
    const currency = tagValue(block, "CURRENCY_CODE").toUpperCase();
    if (!sku || seen.has(sku)) throw new Error("invalid-or-duplicate-retail-sku");
    if (!/^\d{1,10}(?:\.\d{1,2})?$/.test(money) || Number(money) <= 0 || currency !== "RON") {
      throw new Error(`invalid-retail-row:${sku}`);
    }
    seen.add(sku);
    rows.push({ sku, money: Number(money).toFixed(2), currency });
  }
  if (!rows.length) throw new Error("empty-retail-feed");
  return rows;
}

async function fetchRetailInput(source, fetchImpl = fetch) {
  const expected = assertRetailSource(source);
  const response = await retryTransient(async () => {
    const candidate = await fetchImpl(expected, {
      redirect: "error",
      headers: { "User-Agent": "aeno-ro-it4-sync/2.0" },
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
    if (candidate.status === 429 || candidate.status >= 500) {
      await candidate.body?.cancel?.().catch(() => {});
      throw transientHttpError(candidate.status);
    }
    return candidate;
  });
  if (!response.ok) throw new Error(`retail-source-refused:${response.status}`);
  if (response.url && assertRetailSource(response.url).pathname !== expected.pathname) throw new Error("retail-source-changed");
  return { source: "RO-705-PriceAvail", at: new Date().toISOString(), rows: parseRetailXml(await response.text()) };
}

async function main() {
  const source = String(process.env.IT4_RO_RETAIL_FEED_URL || "");
  if (!source) throw new Error("IT4_RO_RETAIL_FEED_URL is required.");
  const payload = await fetchRetailInput(source);
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

if (process.argv[1] && new URL(import.meta.url).pathname.replace(/^\/(.:)/, "$1") === process.argv[1].replace(/\\/g, "/")) {
  main().catch(() => {
    console.error("Could not read the authenticated RO retail feed; no prices were written.");
    process.exitCode = 1;
  });
}

export { assertRetailSource, fetchRetailInput, parseRetailXml };
