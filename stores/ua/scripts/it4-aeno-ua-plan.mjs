function money(value, allowZero = true) {
  const match = /^(\d{1,12})(?:\.(\d+))?$/.exec(String(value ?? "").trim());
  if (!match) return null;
  const fraction = match[2] || "";
  const cents = Number(match[1]) * 100 + Number(fraction.slice(0, 2).padEnd(2, "0")) + Number((fraction[2] || "0") >= "5");
  if (!Number.isSafeInteger(cents) || (cents === 0 && !allowZero)) return null;
  return (cents / 100).toFixed(2);
}

function normalizeSku(value) {
  return String(value || "").trim();
}

function hasManualPromoTag(tags) {
  return Array.isArray(tags) && tags.some((tag) => /^(sale|promo|promotion|manual[-_ ]price|акція|розпродаж)(?:$|[:_-])/iu.test(String(tag || "").trim()));
}

function planPrice(feed, variant, allowLargePriceSkus, largePriceThreshold) {
  const current = money(variant.price);
  const target = feed.price;
  const compareAt = variant.compareAtPrice == null ? null : money(variant.compareAtPrice);
  if (feed.priceError) return { status: "skip", reason: feed.priceError, current, target, compareAt };
  if (!current || !target) return { status: "skip", reason: "invalid-price", current, target, compareAt };
  if (compareAt !== null) {
    return { status: "protected", reason: Number(compareAt) > Number(current) ? "active-promo" : "compare-at-present", current, target, compareAt };
  }
  if (hasManualPromoTag(variant.product?.tags)) {
    return { status: "protected", reason: "promo-or-manual-tag", current, target, compareAt };
  }
  if (current === target) return { status: "equal", reason: null, current, target, compareAt };
  const deltaRatio = Math.abs(Number(target) - Number(current)) / Number(current);
  if (deltaRatio >= largePriceThreshold && !allowLargePriceSkus.has(feed.sku)) {
    return { status: "guarded", reason: `price-change-${(deltaRatio * 100).toFixed(2)}pct`, current, target, compareAt };
  }
  return { status: "update", reason: null, current, target, compareAt };
}

function planInventory(feed, variant) {
  const current = variant.available;
  const target = feed.stock;
  if (feed.stockError) return { status: "skip", reason: feed.stockError, current, target };
  if (!variant.tracked) return { status: "error", reason: "inventory-not-tracked", current, target };
  if (!Number.isInteger(current)) return { status: "error", reason: "target-location-level-missing", current, target };
  return { status: current === target ? "equal" : "update", reason: null, current, target };
}

function buildUaPlan(feedRows, variants, { allowLargePriceSkus = new Set(), largePriceThreshold = 0.25 } = {}) {
  if (!(allowLargePriceSkus instanceof Set) || !(largePriceThreshold > 0 && largePriceThreshold <= 1)) {
    throw new Error("invalid-UA-plan-options");
  }
  const bySku = new Map();
  for (const variant of variants) {
    const sku = normalizeSku(variant.sku);
    if (!sku) continue;
    if (bySku.has(sku)) throw new Error(`duplicate-Shopify-SKU:${sku}`);
    bySku.set(sku, variant);
  }

  const rows = [];
  const missingInShopify = [];
  for (const feed of feedRows) {
    const variant = bySku.get(feed.sku);
    if (!variant) {
      missingInShopify.push({ sku: feed.sku, price: feed.price, stock: feed.stock });
      continue;
    }
    rows.push({
      sku: feed.sku,
      productId: variant.product.id,
      variantId: variant.id,
      inventoryItemId: variant.inventoryItemId,
      title: variant.product.title,
      handle: variant.product.handle,
      price: planPrice(feed, variant, allowLargePriceSkus, largePriceThreshold),
      inventory: planInventory(feed, variant),
    });
  }
  const feedSkus = new Set(feedRows.map((row) => row.sku));
  const extraInShopify = variants
    .filter((variant) => !feedSkus.has(normalizeSku(variant.sku)))
    .map((variant) => ({ sku: normalizeSku(variant.sku) || "<missing>", title: variant.product.title }));
  return { rows, missingInShopify, extraInShopify };
}

function assertUaCoverage(plan, feedCount) {
  if (!Number.isInteger(feedCount) || feedCount < 100 || feedCount > 200) throw new Error("unexpected-UA-feed-count");
  if (plan.rows.length < 100 || plan.rows.length / feedCount < 0.9) {
    throw new Error(`unsafe-UA-SKU-coverage:${plan.rows.length}/${feedCount}`);
  }
  const variantIds = plan.rows.map((row) => row.variantId);
  const inventoryIds = plan.rows.map((row) => row.inventoryItemId);
  if (new Set(variantIds).size !== variantIds.length || new Set(inventoryIds).size !== inventoryIds.length) {
    throw new Error("duplicate-UA-Shopify-identity");
  }
}

export { assertUaCoverage, buildUaPlan, hasManualPromoTag, money, normalizeSku };
