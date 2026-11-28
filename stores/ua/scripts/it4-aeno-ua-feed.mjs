import { retryTransient, transientHttpError } from "./aeno-ua-retry.mjs";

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

function assertUaFeedSource(source) {
  const url = new URL(source);
  if (url.protocol !== "https:" || url.hostname !== "services.it4profit.com" || url.port ||
      url.username || url.password || url.pathname !== "/product/en/508/PriceAvail.xml" || url.hash) {
    throw new Error("wrong-UA-feed-source");
  }
  const keys = [...url.searchParams.keys()];
  if (keys.some((key) => !["USERNAME", "PASSWORD"].includes(key)) ||
      url.searchParams.getAll("USERNAME").length !== 1 || url.searchParams.getAll("PASSWORD").length !== 1 ||
      !url.searchParams.get("USERNAME") || !url.searchParams.get("PASSWORD")) {
    throw new Error("wrong-UA-feed-authentication-shape");
  }
  return url;
}

function parseMoney(value) {
  const text = String(value || "").trim();
  if (!/^\d{1,10}(?:\.\d{1,2})?$/.test(text) || Number(text) <= 0) return null;
  return Number(text).toFixed(2);
}

function parseStock(value) {
  const text = String(value ?? "").trim();
  if (!/^\d+$/.test(text)) return null;
  const number = Number(text);
  return Number.isSafeInteger(number) && number >= 0 ? number : null;
}

function parseUaXml(xml) {
  const source = String(xml || "");
  const blocks = [...source.matchAll(/<PRICE\b[^>]*>([\s\S]*?)<\/PRICE>/gi)].map((match) => match[1]);
  const openCount = source.match(/<PRICE\b/gi)?.length || 0;
  if (!/<CONTENT\b[^>]*>[\s\S]*<PRICES\b[^>]*>[\s\S]*<\/PRICES>[\s\S]*<\/CONTENT>\s*$/i.test(source) ||
      !blocks.length || blocks.length !== openCount) throw new Error("invalid-UA-feed-xml");

  const rows = [];
  const seen = new Set();
  for (const block of blocks) {
    if (tagValue(block, "VENDOR_NAME").toUpperCase() !== "AENO") continue;
    const sku = tagValue(block, "WIC").toUpperCase();
    if (!sku || seen.has(sku)) throw new Error(`missing-or-duplicate-UA-feed-sku:${sku || "empty"}`);
    seen.add(sku);
    const currency = tagValue(block, "CURRENCY_CODE").toUpperCase();
    const rawPrice = tagValue(block, "RETAIL_PRICE");
    const rawStock = tagValue(block, "AVAIL");
    const price = parseMoney(rawPrice);
    const stock = parseStock(rawStock);
    rows.push({
      sku,
      currency,
      price,
      stock,
      priceError: currency !== "UAH" ? "wrong-currency" : price === null ? "invalid-retail-price" : null,
      stockError: stock === null ? "invalid-avail" : null,
    });
  }
  if (rows.length < 100 || rows.length > 200) throw new Error(`unexpected-UA-feed-size:${rows.length}`);
  return rows;
}

async function fetchUaFeed(source, fetchImpl = fetch) {
  const expected = assertUaFeedSource(source);
  const response = await retryTransient(async () => {
    const candidate = await fetchImpl(expected, {
      redirect: "error",
      headers: { "User-Agent": "aeno-ua-it4-github-sync/1.0" },
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
    if (candidate.status === 429 || candidate.status >= 500) {
      await candidate.body?.cancel?.().catch(() => {});
      throw transientHttpError(candidate.status);
    }
    return candidate;
  });
  if (!response.ok) throw new Error(`UA-feed-refused:${response.status}`);
  if (response.url) assertUaFeedSource(response.url);
  return { source: "UA-508-PriceAvail", at: new Date().toISOString(), rows: parseUaXml(await response.text()) };
}

export { assertUaFeedSource, fetchUaFeed, parseMoney, parseStock, parseUaXml };
