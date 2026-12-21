"use strict";

/* 無料配布・セール一覧 (PWA)
 * Data sources (verified to be readable cross-origin from a browser):
 *  - CheapShark deals API: $0 deals (developer-run 100%-off included) + sales
 *  - GamerPower giveaways API: Epic / Steam / GOG giveaways with end dates
 *  - Going-paid (currently free Steam games announced to become paid):
 *    gg.deals freebies RSS and a Google News RSS search restricted to
 *    Steam developer announcements. Neither feed sends CORS headers, and
 *    Steam appdetails/news send none either, so the feeds are read via
 *    the rss2json converter (which reflects the Origin) and the current
 *    Steam price cannot be verified in the browser; the UI says so and
 *    links to the store search + the announcement/report instead.
 * LootScraper feeds and the Epic freeGamesPromotions API send no CORS
 * headers, so a browser cannot read them cross-origin; they are not used.
 * Amazon Luna has no browser-readable public API, so it is link-only and
 * is not part of the 無料まとめ (free summary) category.
 */

const CHEAPSHARK = "https://www.cheapshark.com/api/1.0/deals";
const GAMERPOWER = "https://www.gamerpower.com/api/giveaways";
const RSS2JSON = "https://api.rss2json.com/v1/api.json?rss_url=";
const GG_FREEBIES_FEED = "https://gg.deals/us/news/freebies/feed/";
const STEAM_NEWS_QUERY =
  'site:store.steampowered.com/news ("going paid" OR "becoming a paid" OR "become a paid" OR "free-to-paid" OR "free to paid") when:45d';
const GOOGLE_NEWS_FEED =
  "https://news.google.com/rss/search?q=" +
  encodeURIComponent(STEAM_NEWS_QUERY) + "&hl=en-US&gl=US&ceid=US:en";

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
  goingPaid: [],
  sales: [],
  category: "summary",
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
    let prev = byId.get(item.id);
    if (!prev) {
      const norm = normTitle(item.title);
      for (const existing of byId.values()) {
        const existingNorm = normTitle(existing.title);
        const [shorter, longer] = norm.length < existingNorm.length
          ? [norm, existingNorm] : [existingNorm, norm];
        if (shorter.length >= 8 && longer.endsWith(shorter)) { prev = existing; break; }
      }
    }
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

/* ---------- going-paid (currently free, announced to become paid) ---------- */

const PAID_RE =
  /(going paid|becomes? a paid|becoming a paid|paid-for title|free-to-paid|free to paid|moving from free|transition(?:ing)? (?:from free|to (?:a )?(?:paid|one-time))|switch(?:ing)? to paid|before the switch|jumps to \$|goes to \$\d|will cost \$|leaves early access and becomes)/i;
const PAID_EXCLUDE_RE =
  /(roundup|demo|free trial|free weekend|now available as a paid|is now (?:a )?paid)/i;

function extractGoingPaidName(title) {
  const t = title.trim().replace(/\s*-\s*(Steam|GG\.deals)\s*$/i, "");
  if (t.includes(" - ")) {
    const [head, rest] = t.split(/ - (.+)/s).filter(Boolean);
    if (rest && (PAID_RE.test(rest) || /paid|goes to \$/i.test(rest))) return head.trim();
  }
  const patterns = [
    /^Claim (.+?) FREE\b/i,
    /^FREE-to-play (.+?) is going paid\b/i,
    /^(.+?) is (?:going|becoming) (?:a )?paid\b/i,
    /^(.+?) (?:is|are) FREE\b/i,
    /^(.+?) will (?:become|go) (?:a )?paid\b/i,
    /^(.+?) goes to \$\d/i,
    /^(.+?) Is Becoming a Paid Game\b/i,
  ];
  for (const p of patterns) {
    const m = t.match(p);
    if (m) {
      const name = m[1].trim().replace(/[:\s]+$/, "");
      if (!["thisfreegame", "thisgame", "freegame", ""].includes(normTitle(name))) return name;
    }
  }
  return "";
}

const MONTHS = {
  january: 0, february: 1, march: 2, april: 3, may: 4, june: 5,
  july: 6, august: 7, september: 8, october: 9, november: 10, december: 11,
  jan: 0, feb: 1, mar: 2, apr: 3, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

function parseGoingPaidDate(text, refDate) {
  let m = text.match(/([A-Za-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b/);
  if (m && MONTHS[m[1].toLowerCase()] != null) {
    return new Date(Date.UTC(Number(m[3]), MONTHS[m[1].toLowerCase()], Number(m[2]), 12));
  }
  m = text.match(/(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]+)\s+(\d{4})\b/);
  if (m && MONTHS[m[2].toLowerCase()] != null) {
    return new Date(Date.UTC(Number(m[3]), MONTHS[m[2].toLowerCase()], Number(m[1]), 12));
  }
  m = text.match(/\b(?:on|until|before|starting|from)\s+([A-Za-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?\b/i);
  if (m && MONTHS[m[1].toLowerCase()] != null) {
    let year = refDate.getFullYear();
    let cand = new Date(Date.UTC(year, MONTHS[m[1].toLowerCase()], Number(m[2]), 12));
    if (cand.getTime() < refDate.getTime() - 60 * 86400000) {
      year += 1;
      cand = new Date(Date.UTC(year, MONTHS[m[1].toLowerCase()], Number(m[2]), 12));
    }
    return cand;
  }
  return null;
}

function parsePlannedPrice(text) {
  const m =
    text.match(/(?:cost|price|jumps to|goes to|for|at)\s*(?:US)?\$(\d+\.\d{2})/i) ||
    text.match(/\$(\d+\.\d{2})/);
  return m ? `$${m[1]}` : "";
}

async function fetchGoingPaidFeed(feedUrl) {
  const data = await fetchJson(RSS2JSON + encodeURIComponent(feedUrl));
  if (!data || data.status !== "ok" || !Array.isArray(data.items)) {
    throw new Error("rss2json unavailable");
  }
  const cutoff = Date.now() - 45 * 86400000;
  const items = [];
  for (const it of data.items) {
    const title = (it.title || "").trim();
    const desc = (it.description || it.content || "").replace(/<[^>]+>/g, " ");
    const pub = it.pubDate ? new Date(it.pubDate.replace(" ", "T") + "Z") : null;
    if (pub && !Number.isNaN(pub.getTime()) && pub.getTime() < cutoff) continue;
    if (PAID_EXCLUDE_RE.test(title)) continue;
    if (!PAID_RE.test(`${title} ${desc}`)) continue;
    const name = extractGoingPaidName(title);
    if (!name) continue;
    const endDate = parseGoingPaidDate(title, pub || new Date());
    items.push({
      id: `Steam:${normTitle(name)}`,
      title: name,
      platform: "Steam",
      kind: "going-paid",
      endDate,
      endDateOnly: Boolean(endDate),
      plannedPrice: parsePlannedPrice(title),
      announcementUrl: it.link || "",
      // No CORS-readable Steam search API, so link to the store search
      // page for the exact title instead of guessing an app id.
      url: `https://store.steampowered.com/search/?term=${encodeURIComponent(name)}`,
      image: it.thumbnail || (it.enclosure && it.enclosure.link) || "",
      source: "gg.deals / Steam告知報道",
    });
  }
  return items;
}

async function fetchGoingPaid() {
  const results = await Promise.allSettled([
    fetchGoingPaidFeed(GG_FREEBIES_FEED),
    fetchGoingPaidFeed(GOOGLE_NEWS_FEED),
  ]);
  const items = [];
  let failures = 0;
  for (const r of results) {
    if (r.status === "fulfilled") items.push(...r.value);
    else failures += 1;
  }
  if (failures === results.length) throw new Error("going-paid feeds unavailable");
  const byId = new Map();
  for (const item of items) {
    let prev = byId.get(item.id);
    if (!prev) {
      const norm = normTitle(item.title);
      for (const existing of byId.values()) {
        const existingNorm = normTitle(existing.title);
        const [shorter, longer] = norm.length < existingNorm.length
          ? [norm, existingNorm] : [existingNorm, norm];
        if (shorter.length >= 8 && longer.endsWith(shorter)) { prev = existing; break; }
      }
    }
    if (!prev) {
      byId.set(item.id, item);
    } else {
      const mergedTitle =
        normTitle(item.title).length < normTitle(prev.title).length ? item.title : prev.title;
      byId.set(prev.id, {
        ...prev,
        id: `Steam:${normTitle(mergedTitle)}`,
        title: mergedTitle,
        endDate: prev.endDate || item.endDate,
        endDateOnly: Boolean(prev.endDate || item.endDate),
        plannedPrice: prev.plannedPrice || item.plannedPrice,
        image: prev.image || item.image,
        announcementUrl: prev.announcementUrl || item.announcementUrl,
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

function summaryItems() {
  // 無料まとめ: giveaways + developer giveaways + going-paid, deduped by
  // platform + normalized title. Sales are excluded. Amazon Luna cannot
  // be fetched in the browser, so it is not included (noted in the UI).
  const byId = new Map();
  for (const item of [...state.giveaways, ...state.goingPaid]) {
    const prev = byId.get(item.id);
    if (!prev) {
      byId.set(item.id, item);
    } else if (item.kind === "going-paid" && prev.kind !== "going-paid") {
      byId.set(item.id, {
        ...item,
        image: item.image || prev.image,
        endDate: item.endDate || prev.endDate,
      });
    } else {
      byId.set(item.id, {
        ...prev,
        image: prev.image || item.image,
        endDate: prev.endDate || item.endDate,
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

function formatGoingPaidDate(item) {
  if (!item.endDate) return "有料化日: 告知・報道で確認";
  // Date-only announcement: show the announced calendar date as-is.
  const fmt = new Intl.DateTimeFormat("ja-JP", {
    timeZone: "UTC",
    month: "numeric",
    day: "numeric",
    weekday: "short",
  });
  const label = `有料化予定日: ${fmt.format(item.endDate)}`;
  return item.endDate.getTime() < Date.now()
    ? `${label}（過ぎていますが、まだ無料の場合があります。ストアで確認してください）`
    : label;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function renderFreeList(container, allItems, emptyText) {
  container.replaceChildren();
  const items = allItems.filter((g) => {
    if (state.platform !== "all" && g.platform !== state.platform) return false;
    if (state.unclaimedOnly && state.claimed.has(g.id)) return false;
    return true;
  });
  if (items.length === 0) {
    container.append(el("p", "empty",
      state.platform === "Amazon Luna"
        ? "Amazon Lunaの配布はこのページでは取得できません。下のPrime Gamingリンクから確認してください。"
        : emptyText));
    return;
  }
  for (const g of items) {
    const claimed = state.claimed.has(g.id);
    const goingPaid = g.kind === "going-paid";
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
    const badge = el("span", `badge ${goingPaid ? "going-paid" : "free"}`,
      goingPaid ? "有料化予定" : "無料");
    meta.append(badge, document.createTextNode(` ${g.platform}`));
    if (goingPaid && g.plannedPrice) {
      meta.append(document.createTextNode(`（有料化後の予定価格 ${g.plannedPrice}）`));
    } else if (g.worth) {
      meta.append(document.createTextNode(`（通常 ${g.worth}）`));
    }
    card.append(meta);
    card.append(el("p", "meta",
      goingPaid ? formatGoingPaidDate(g) : formatDeadline(g.endDate)));

    const actions = el("div", "actions");
    const link = el("a", "primary", goingPaid ? "Steamで確認" : "受け取りページへ");
    link.href = g.url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.setAttribute("aria-label",
      goingPaid ? `${g.title} をSteamで確認` : `${g.title} の受け取りページへ（${g.platform}）`);
    actions.append(link);
    if (goingPaid && g.announcementUrl) {
      const ann = el("a", null, "告知・報道");
      ann.href = g.announcementUrl;
      ann.target = "_blank";
      ann.rel = "noopener noreferrer";
      ann.setAttribute("aria-label", `${g.title} の有料化の告知・報道`);
      actions.append(ann);
    }
    const toggle = el("button", null, claimed ? "✓ 受け取り済み" : "受け取り済みにする");
    toggle.type = "button";
    toggle.setAttribute("aria-pressed", String(claimed));
    toggle.setAttribute("aria-label", `${g.title} を受け取り済みとして${claimed ? "解除" : "マーク"}`);
    toggle.addEventListener("click", () => {
      if (state.claimed.has(g.id)) state.claimed.delete(g.id);
      else state.claimed.add(g.id);
      saveClaimed();
      renderFreeLists();
    });
    actions.append(toggle);
    card.append(actions);
    container.append(card);
  }
}

function renderFreeLists() {
  renderFreeList($("#summary"), summaryItems(),
    "現在表示できる無料ゲームはありません。");
  renderFreeList($("#giveaways"), state.giveaways,
    "現在表示できる無料配布はありません。");
  renderFreeList($("#going-paid"), state.goingPaid,
    "現在表示できる有料化予定の無料ゲームはありません。取得できなかった場合は下のgg.dealsリンクから確認してください。");
}

function renderGiveaways() {
  renderFreeLists();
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
      goingPaid: state.goingPaid,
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
    state.goingPaid = (cache.goingPaid || []).map((g) => ({
      ...g,
      endDate: g.endDate ? new Date(g.endDate) : null,
    }));
    state.sales = cache.sales || [];
    state.updatedAt = cache.updatedAt ? new Date(cache.updatedAt) : null;
    return state.giveaways.length > 0 || state.goingPaid.length > 0 || state.sales.length > 0;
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

  const [csFree, gp, goingPaid, sales] = await Promise.allSettled([
    fetchCheapSharkFree(),
    fetchGamerPower(),
    fetchGoingPaid(),
    fetchSales(),
  ]);

  const giveawayItems = [];
  if (csFree.status === "fulfilled") giveawayItems.push(...csFree.value);
  else errors.push("CheapShark（無料配布）");
  if (gp.status === "fulfilled") giveawayItems.push(...gp.value);
  else errors.push("GamerPower");

  if (giveawayItems.length > 0) state.giveaways = dedupeGiveaways(giveawayItems);
  if (goingPaid.status === "fulfilled") state.goingPaid = goingPaid.value;
  else errors.push("有料化予定（gg.deals / Steam告知報道）");
  if (sales.status === "fulfilled") state.sales = sales.value;
  else errors.push("CheapShark（セール）");

  if (giveawayItems.length > 0 || goingPaid.status === "fulfilled" || sales.status === "fulfilled") {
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

function setCategory(category) {
  state.category = category;
  document.querySelectorAll("#category-tabs .tab").forEach((tab) =>
    tab.setAttribute("aria-pressed", String(tab.dataset.category === category)));
  for (const name of ["summary", "giveaways", "going-paid", "sales"]) {
    document.getElementById(`panel-${name}`).hidden = name !== category;
  }
  document.getElementById("free-controls").hidden = category === "sales";
}
document.querySelectorAll("#category-tabs .tab").forEach((tab) => {
  tab.addEventListener("click", () => setCategory(tab.dataset.category));
});
setCategory(state.category);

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
