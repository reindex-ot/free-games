"use strict";

/* 無料配布・セール一覧 (PWA)
 * Data sources (verified to send Access-Control-Allow-Origin: *):
 *  - CheapShark deals API: $0 deals (developer-run 100%-off included) + sales
 *  - GamerPower giveaways API: Epic / Steam / GOG giveaways with end dates
 * LootScraper feeds and the Epic freeGamesPromotions API send no CORS
 * headers, so a browser cannot read them cross-origin; they are not used.
 * Amazon Luna has no browser-readable public API, so it is link-only.
 */

const CHEAPSHARK = "https://www.cheapshark.com/api/1.0/deals";
const GAMERPOWER = "https://www.gamerpower.com/api/giveaways";

const STORE_NAMES = {
  "1": "Steam",
  "7": "GOG",
  "8": "EA App",
  "11": "Humble Store",
  "13": "Ubisoft Store",
  "15": "Fanatical",
  "25": "Epic Games Store",
};
const GIVEAWAY_STORE_IDS = ["1", "7", "25"]; // Steam, GOG, Epic
const SALE_STORE_IDS = ["1", "7", "25", "11", "15", "13", "8"];

const CLAIMED_KEY = "free-games-claimed-v1";
const CACHE_KEY = "free-games-cache-v1";

const state = {
  giveaways: [],
  sales: [],
  platform: "all",
  unclaimedOnly: false,
  claimed: loadClaimed(),
  updatedAt: null,
};

function loadClaimed() {
  try {
    return new Set(JSON.parse(localStorage.getItem(CLAIMED_KEY) || "[]"));
  } catch {
    return new Set();
  }
}

function saveClaimed() {
  try {
    localStorage.setItem(CLAIMED_KEY, JSON.stringify([...state.claimed]));
  } catch { /* storage unavailable */ }
}

function normTitle(title) {
  return title.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

function isNoiseTitle(title) {
  // Starter packs / DLC / in-game currency are not game giveaways.
  return /\b(starter pack|dlc|season pass|currency|coins?|points? pack|skin|outfit)\b/i.test(title);
}

async function fetchJson(url) {
  const res = await fetch(url, { headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/* ---------- giveaways ---------- */

async function fetchCheapSharkFree() {
  const url = `${CHEAPSHARK}?storeID=${GIVEAWAY_STORE_IDS.join(",")}&upperPrice=0&onSale=1&pageSize=60`;
  const deals = await fetchJson(url);
  return deals
    .filter((d) => Number(d.salePrice) === 0 && Number(d.normalPrice) > 0 && d.isOnSale === "1")
    .filter((d) => !isNoiseTitle(d.title))
    .map((d) => ({
      id: `${STORE_NAMES[d.storeID]}:${normTitle(d.title)}`,
      title: d.title,
      platform: STORE_NAMES[d.storeID] || `Store ${d.storeID}`,
      endDate: null, // CheapShark publishes no end date
      url: `https://www.cheapshark.com/redirect?dealID=${d.dealID}`,
      image: d.thumb || "",
      worth: `$${Number(d.normalPrice).toFixed(2)}`,
      source: "CheapShark",
    }));
}

const GAMERPOWER_PLATFORMS = [
  ["epic-games-store", "Epic Games Store"],
  ["steam", "Steam"],
  ["gog", "GOG"],
];

async function fetchGamerPower() {
  const results = await Promise.allSettled(
    GAMERPOWER_PLATFORMS.map(async ([slug, label]) => {
      const items = await fetchJson(`${GAMERPOWER}?platform=${slug}&type=game`);
      if (!Array.isArray(items)) return [];
      return items
        .filter((g) => g.status === "Active" && g.type === "Game")
        .map((g) => {
          const title = g.title.replace(/\s*\([^)]*\)\s*(key\s*)?Giveaway\s*$/i, "").trim();
          const end = parseGamerPowerDate(g.end_date);
          return {
            id: `${label}:${normTitle(title)}`,
            title,
            platform: label,
            endDate: end,
            url: g.open_giveaway_url,
            image: g.image || g.thumbnail || "",
            worth: g.worth && g.worth !== "N/A" ? g.worth : "",
            source: "GamerPower",
          };
        })
        .filter((g) => !isNoiseTitle(g.title))
        .filter((g) => !g.endDate || g.endDate.getTime() > Date.now() - 86400000);
    })
  );
  const items = [];
  let failures = 0;
  for (const r of results) {
    if (r.status === "fulfilled") items.push(...r.value);
    else failures += 1;
  }
  if (failures === results.length) throw new Error("GamerPower unavailable");
  return items;
}

function parseGamerPowerDate(text) {
  if (!text || text.startsWith("N/A")) return null;
  // Format: "2026-12-17 23:59:00" — effectively a date; keep it as-is and
  // display date-only so we never promise a wrong claim time.
  const m = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 23, 59, 59);
}

function dedupeGiveaways(items) {
  const byId = new Map();
  for (const item of items) {
    const prev = byId.get(item.id);
    if (!prev) {
      byId.set(item.id, item);
    } else {
      // Prefer the entry with an end date / image; merge missing fields.
      const [keep, other] = prev.endDate || !item.endDate ? [prev, item] : [item, prev];
      byId.set(item.id, {
        ...keep,
        image: keep.image || other.image,
        worth: keep.worth || other.worth,
        endDate: keep.endDate || other.endDate,
      });
    }
  }
  return [...byId.values()].sort((a, b) => {
    if (a.endDate && b.endDate) return a.endDate - b.endDate;
    if (a.endDate) return -1;
    if (b.endDate) return 1;
    return a.title.localeCompare(b.title, "ja");
  });
}

/* ---------- sales ---------- */

async function fetchSales() {
  const pages = [0, 1];
  const results = await Promise.allSettled(
    pages.map((page) =>
      fetchJson(
        `${CHEAPSHARK}?storeID=${SALE_STORE_IDS.join(",")}&onSale=1&pageSize=60&pageNumber=${page}&sortBy=Deal%20Rating&desc=1`
      )
    )
  );
  const deals = [];
  let failures = 0;
  for (const r of results) {
    if (r.status === "fulfilled") deals.push(...r.value);
    else failures += 1;
  }
  if (failures === results.length) throw new Error("CheapShark unavailable");
  const seen = new Set();
  return deals
    .filter((d) => Number(d.savings) >= 40 && Number(d.salePrice) > 0)
    .filter((d) => {
      const key = `${d.storeID}:${normTitle(d.title)}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 60)
    .map((d) => ({
      id: `sale:${d.storeID}:${normTitle(d.title)}`,
      title: d.title,
      platform: STORE_NAMES[d.storeID] || `Store ${d.storeID}`,
      salePrice: Number(d.salePrice),
      normalPrice: Number(d.normalPrice),
      savings: Math.round(Number(d.savings)),
      steamRating: Number(d.steamRatingPercent) || null,
      url: `https://www.cheapshark.com/redirect?dealID=${d.dealID}`,
      image: d.thumb || "",
    }));
}

/* ---------- rendering ---------- */

const $ = (sel) => document.querySelector(sel);

function formatDeadline(date) {
  if (!date) return "受け取り期限: 不明";
  const fmt = new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    month: "numeric",
    day: "numeric",
    weekday: "short",
  });
  return `受け取り期限: ${fmt.format(date)}まで`;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function renderGiveaways() {
  const container = $("#giveaways");
  container.replaceChildren();
  const items = state.giveaways.filter((g) => {
    if (state.platform !== "all" && g.platform !== state.platform) return false;
    if (state.unclaimedOnly && state.claimed.has(g.id)) return false;
    return true;
  });
  if (items.length === 0) {
    container.append(el("p", "empty",
      state.platform === "Amazon Luna"
        ? "Amazon Lunaの配布はこのページでは取得できません。下のPrime Gamingリンクから確認してください。"
        : "現在表示できる無料配布はありません。"));
    return;
  }
  for (const g of items) {
    const claimed = state.claimed.has(g.id);
    const card = el("article", `card${claimed ? " claimed" : ""}`);
    if (g.image) {
      const img = el("img", "thumb");
      img.src = g.image;
      img.alt = "";
      img.loading = "lazy";
      card.append(img);
    }
    card.append(el("h3", null, g.title));
    const meta = el("p", "meta");
    const badge = el("span", "badge free", "無料");
    meta.append(badge, document.createTextNode(` ${g.platform}`));
    if (g.worth) meta.append(document.createTextNode(`（通常 ${g.worth}）`));
    card.append(meta);
    card.append(el("p", "meta", formatDeadline(g.endDate)));

    const actions = el("div", "actions");
    const link = el("a", "primary", "受け取りページへ");
    link.href = g.url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.setAttribute("aria-label", `${g.title} の受け取りページへ（${g.platform}）`);
    const toggle = el("button", null, claimed ? "✓ 受け取り済み" : "受け取り済みにする");
    toggle.type = "button";
    toggle.setAttribute("aria-pressed", String(claimed));
    toggle.setAttribute("aria-label", `${g.title} を受け取り済みとして${claimed ? "解除" : "マーク"}`);
    toggle.addEventListener("click", () => {
      if (state.claimed.has(g.id)) state.claimed.delete(g.id);
      else state.claimed.add(g.id);
      saveClaimed();
      renderGiveaways();
    });
    actions.append(link, toggle);
    card.append(actions);
    container.append(card);
  }
}

function renderSales() {
  const container = $("#sales");
  container.replaceChildren();
  const query = $("#sale-search").value.trim().toLowerCase();
  const store = $("#sale-store").value;
  const items = state.sales.filter((s) => {
    if (store !== "all" && s.platform !== store) return false;
    if (query && !s.title.toLowerCase().includes(query)) return false;
    return true;
  });
  if (items.length === 0) {
    container.append(el("p", "empty", "条件に合うセールはありません。"));
    return;
  }
  for (const s of items) {
    const card = el("article", "card");
    if (s.image) {
      const img = el("img", "thumb");
      img.src = s.image;
      img.alt = "";
      img.loading = "lazy";
      card.append(img);
    }
    card.append(el("h3", null, s.title));
    card.append(el("p", "meta", s.platform + (s.steamRating ? ` / Steam評価 ${s.steamRating}%` : "")));
    const price = el("p", "price");
    price.append(
      el("span", "was", `$${s.normalPrice.toFixed(2)}`),
      el("span", null, `$${s.salePrice.toFixed(2)} `),
      el("span", "off", `-${s.savings}%`)
    );
    card.append(price);
    const actions = el("div", "actions");
    const link = el("a", "primary", "ストアで見る");
    link.href = s.url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.setAttribute("aria-label", `${s.title} を${s.platform}で見る`);
    actions.append(link);
    card.append(actions);
    container.append(card);
  }
}

function renderSaleStoreOptions() {
  const select = $("#sale-store");
  const current = select.value;
  const stores = [...new Set(state.sales.map((s) => s.platform))].sort();
  select.replaceChildren(new Option("すべてのストア", "all"));
  for (const store of stores) select.append(new Option(store, store));
  if (stores.includes(current)) select.value = current;
}

function renderUpdated() {
  $("#last-updated").textContent = state.updatedAt
    ? `最終更新: ${new Intl.DateTimeFormat("ja-JP", {
        timeZone: "Asia/Tokyo", month: "numeric", day: "numeric",
        hour: "2-digit", minute: "2-digit",
      }).format(state.updatedAt)}`
    : "";
}

/* ---------- data loading ---------- */

function saveCache() {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify({
      giveaways: state.giveaways,
      sales: state.sales,
      updatedAt: state.updatedAt ? state.updatedAt.toISOString() : null,
    }));
  } catch { /* ignore */ }
}

function loadCache() {
  try {
    const cache = JSON.parse(localStorage.getItem(CACHE_KEY) || "null");
    if (!cache) return false;
    state.giveaways = (cache.giveaways || []).map((g) => ({
      ...g,
      endDate: g.endDate ? new Date(g.endDate) : null,
    }));
    state.sales = cache.sales || [];
    state.updatedAt = cache.updatedAt ? new Date(cache.updatedAt) : null;
    return state.giveaways.length > 0 || state.sales.length > 0;
  } catch {
    return false;
  }
}

async function refresh() {
  const btn = $("#refresh-btn");
  const status = $("#source-status");
  btn.disabled = true;
  status.textContent = "取得中…";
  const errors = [];

  const [csFree, gp, sales] = await Promise.allSettled([
    fetchCheapSharkFree(),
    fetchGamerPower(),
    fetchSales(),
  ]);

  const giveawayItems = [];
  if (csFree.status === "fulfilled") giveawayItems.push(...csFree.value);
  else errors.push("CheapShark（無料配布）");
  if (gp.status === "fulfilled") giveawayItems.push(...gp.value);
  else errors.push("GamerPower");

  if (giveawayItems.length > 0) state.giveaways = dedupeGiveaways(giveawayItems);
  if (sales.status === "fulfilled") state.sales = sales.value;
  else errors.push("CheapShark（セール）");

  if (giveawayItems.length > 0 || sales.status === "fulfilled") {
    state.updatedAt = new Date();
    saveCache();
  }

  status.textContent = errors.length
    ? `取得できなかった情報源: ${errors.join("、")}（表示は前回取得分を含む場合があります）`
    : "";
  btn.disabled = false;
  renderGiveaways();
  renderSaleStoreOptions();
  renderSales();
  renderUpdated();
}

/* ---------- init ---------- */

document.querySelectorAll("#platform-chips .chip").forEach((chip) => {
  chip.addEventListener("click", () => {
    state.platform = chip.dataset.platform;
    document.querySelectorAll("#platform-chips .chip").forEach((c) =>
      c.setAttribute("aria-pressed", String(c === chip)));
    renderGiveaways();
  });
});
$("#unclaimed-only").addEventListener("change", (e) => {
  state.unclaimedOnly = e.target.checked;
  renderGiveaways();
});
$("#sale-search").addEventListener("input", renderSales);
$("#sale-store").addEventListener("change", renderSales);
$("#refresh-btn").addEventListener("click", refresh);

if (loadCache()) {
  renderGiveaways();
  renderSaleStoreOptions();
  renderSales();
  renderUpdated();
}
refresh();

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("sw.js").catch(() => { /* offline support optional */ });
  });
}
