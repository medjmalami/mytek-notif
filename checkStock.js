#!/usr/bin/env node
/**
 * Stock checker for mytek.tn (Magento-based store)
 *
 * Polls a product page on an interval. Detects in-stock / out-of-stock
 * using several overlapping signals (Magento stock div, add-to-cart
 * button presence, and raw text fallback), so it keeps working even if
 * one selector changes. Sends a push notification via ntfy.sh the
 * moment the product goes IN STOCK (and optionally on every check).
 *
 * Usage:
 *   node check-stock.js
 *
 * Config: edit the CONFIG block below, or set env vars (see README.md).
 */

const cheerio = require("cheerio");

// ---------------------------------------------------------------------------
// CONFIG
// ---------------------------------------------------------------------------
const CONFIG = {
  url:
    process.env.PRODUCT_URL,

  // ntfy.sh topic — pick anything unique (treat it like a secret URL slug),
  // then subscribe to the SAME topic name in the ntfy app on your phone.
  ntfyTopic: process.env.NTFY_TOPIC,

  // How often to check, in minutes.
  intervalMinutes: Number(process.env.CHECK_INTERVAL_MIN),

  // Notify every single check (not just on change)? Useful for a sanity
  // check overnight, but noisier. Default: only notify on IN-STOCK or on
  // the very first check (so you know it's running).
  notifyEveryCheck: process.env.NOTIFY_EVERY_CHECK === "true",
};

// ---------------------------------------------------------------------------

let lastStatus = null; // null | "in_stock" | "out_of_stock" | "unknown"
let checkCount = 0;

async function fetchPage(url) {
  const res = await fetch(url, {
    headers: {
      "User-Agent":
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
      "Accept-Language": "fr-FR,fr;q=0.9",
    },
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching ${url}`);
  }
  return res.text();
}

/**
 * Returns { status: "in_stock" | "out_of_stock" | "unknown", reason: string }
 */
function detectStock(html) {
  const $ = cheerio.load(html);

  // Signal 1 (most reliable): Magento's schema.org microdata block, confirmed
  // on mytek.tn as:
  // <div class="stock unavailable" itemprop="availability"
  //      href="https://schema.org/OutOfStock" data-role="stockStatus"
  //      title="Epuisé"><span>Epuisé</span></div>
  const stockStatusEl = $('[data-role="stockStatus"]').first();
  if (stockStatusEl.length) {
    const href = (stockStatusEl.attr("href") || "").toLowerCase();
    const cls = (stockStatusEl.attr("class") || "").toLowerCase();
    const title = (stockStatusEl.attr("title") || "").toLowerCase();

    if (href.includes("outofstock") || cls.includes("unavailable") || title.includes("epuis")) {
      return { status: "out_of_stock", reason: "data-role=stockStatus -> OutOfStock/unavailable/Epuisé" };
    }
    if (href.includes("instock") || cls.includes("available") || title.includes("stock")) {
      return { status: "in_stock", reason: "data-role=stockStatus -> InStock/available" };
    }
  }

  // Signal 2: same block but matched purely by class (in case data-role
  // attribute ever changes)
  const stockDiv = $(".stock").first();
  if (stockDiv.length) {
    const cls = (stockDiv.attr("class") || "").toLowerCase();
    if (cls.includes("unavailable")) {
      return { status: "out_of_stock", reason: "div.stock.unavailable found" };
    }
    if (cls.includes("available")) {
      return { status: "in_stock", reason: "div.stock.available found" };
    }
  }

  // Signal 3: add-to-cart button presence (Magento hides/removes it when OOS)
  const addToCartBtn = $(
    "#product-addtocart-button, button.tocart, button[title*='Panier'], button[title*='panier']"
  );
  const hasEnabledAddToCart =
    addToCartBtn.length > 0 && addToCartBtn.attr("disabled") === undefined;

  // Signal 4: raw text scan (last-resort fallback)
  const bodyText = $("body").text().replace(/\s+/g, " ").toLowerCase();
  const mentionsOutOfStock = /rupture de stock|en rupture|épuisé|epuisé|indisponible/.test(
    bodyText
  );
  const mentionsInStock = /\ben stock\b/.test(bodyText);

  if (mentionsOutOfStock && !hasEnabledAddToCart) {
    return { status: "out_of_stock", reason: "text mentions épuisé/rupture de stock" };
  }
  if (hasEnabledAddToCart || mentionsInStock) {
    return { status: "in_stock", reason: "add-to-cart button enabled / 'en stock' text" };
  }

  return { status: "unknown", reason: "no reliable signal found" };
}

async function sendNtfy(title, message, opts = {}) {
  // Use ntfy's JSON publish format instead of custom headers — HTTP headers
  // are ASCII-only, so emoji/accents in a "Title" header throw on strict
  // runtimes like Bun. The JSON body has no such restriction.
  const res = await fetch(`https://ntfy.sh/`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      topic: CONFIG.ntfyTopic,
      title,
      message,
      priority:
        { urgent: 5, high: 4, default: 3, low: 2, min: 1 }[opts.priority || "default"],
      tags: opts.tags ? opts.tags.split(",") : undefined,
      click: CONFIG.url || undefined,
    }),
  });
  if (!res.ok) {
    console.error(`[ntfy] Failed to send notification: HTTP ${res.status}`);
  }
}

function timestamp() {
  return new Date().toLocaleString("fr-TN", { timeZone: "Africa/Tunis" });
}

async function runCheck() {
  checkCount++;
  console.log(`\n[${timestamp()}] Check #${checkCount} — fetching page...`);

  let result;
  try {
    const html = await fetchPage(CONFIG.url);

    // Diagnostics: confirm we actually got the real product page, not a
    // stripped/cached/bot-blocked variant.
    const $check = cheerio.load(html);
    const titleTag = $check("title").text().trim();
    const hasStockBlock = html.includes('data-role="stockStatus"');
    console.log(`[debug] HTML length: ${html.length} chars`);
    console.log(`[debug] <title>: ${titleTag || "(none found)"}`);
    console.log(`[debug] Contains stockStatus block: ${hasStockBlock}`);

    result = detectStock(html);

    if (result.status === "unknown") {
      const fs = require("fs");
      fs.writeFileSync("debug-page.html", html);
      const matches = [...html.matchAll(/.{80}stock.{80}/gis)].map((m) => m[0]);
      console.log(`[debug] Saved full page to debug-page.html`);
      console.log(`[debug] Found ${matches.length} snippet(s) mentioning "stock":`);
      matches.slice(0, 10).forEach((m, i) => console.log(`  ${i + 1}: ${m.replace(/\s+/g, " ")}`));
    }
  } catch (err) {
    console.error(`[${timestamp()}] Fetch/parse error:`, err.message);
    if (checkCount === 1 || CONFIG.notifyEveryCheck) {
      await sendNtfy(
        "⚠️ Stock checker error",
        `Couldn't fetch the page: ${err.message}`,
        { priority: "high", tags: "warning" }
      );
    }
    return;
  }

  console.log(`[${timestamp()}] Status: ${result.status} (${result.reason})`);

  const changed = result.status !== lastStatus;

  if (result.status === "in_stock" && (changed || CONFIG.notifyEveryCheck)) {
    await sendNtfy(
      "🟢 EN STOCK !",
      `Le tapis de souris Kaisen XXL est disponible.\n${CONFIG.url}`,
      { priority: "urgent", tags: "tada,shopping" }
    );
  } else if (result.status === "out_of_stock" && (changed || CONFIG.notifyEveryCheck)) {
    await sendNtfy(
      "🔴 Toujours en rupture",
      `Pas encore disponible (vérifié à ${timestamp()}).`,
      { priority: "low", tags: "x" }
    );
  } else if (result.status === "unknown" && checkCount === 1) {
    // First check couldn't determine status — flag it once so you can
    // tweak the script instead of silently polling something broken.
    await sendNtfy(
      "🟡 Statut incertain",
      `Je n'ai pas réussi à détecter le statut du stock automatiquement. Vérifie le site manuellement et ajuste le script si besoin.\n${CONFIG.url}`,
      { priority: "high", tags: "question" }
    );
  }

  lastStatus = result.status;
}

async function main() {
  console.log("Stock checker started.");
  console.log(`URL: ${CONFIG.url}`);
  console.log(`ntfy topic: ${CONFIG.ntfyTopic}`);
  console.log(`Interval: every ${CONFIG.intervalMinutes} minute(s)`);
  console.log(
    `Subscribe on your phone: open the ntfy app -> Add subscription -> topic "${CONFIG.ntfyTopic}"`
  );

  await runCheck(); // run once immediately
  setInterval(runCheck, CONFIG.intervalMinutes * 60 * 1000);
}

main();
