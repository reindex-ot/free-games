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
 * is not part of the ホーム (home / free summary) category.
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
// v2: cached items from v1 carry cheapshark.com/redirect URLs, which
// CheapShark's Cloudflare blocks; drop that cache instead of reusing it.
const CACHE_KEY = "free-games-cache-v2";

const state = {
  giveaways: [],
  goingPaid: [],
  sales: [],
  category: "summary",
  view: "category",
  refreshing: false,
  platform: "all",
  unclaimedOnly: false,
  query: "",
  freeSort: "deadline",
  salesSort: "rating",
  saleStore: "all",
  salePrice: 0,
  claimed: loadClaimed(),
  updatedAt: null,
  sources: {},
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
  return title.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

// External links come from feeds; only https links to expected hosts are
// shown. Anything else is dropped or replaced with a store search link.
const EXPECTED_HOSTS = [
  "store.steampowered.com", "steamcommunity.com", "store.epicgames.com",
  "www.gog.com", "gog.com", "luna.amazon.co.jp", "luna.amazon.com",
  "www.humblebundle.com", "www.fanatical.com", "store.ubisoft.com",
  "store.ea.com", "gg.deals", "gamenotif.com", "news.google.com",
  "steamstore-a.akamaihd.net",
];
function safeExternalUrl(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== "https:") return "";
    const host = u.hostname.toLowerCase();
    const ok = EXPECTED_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
    return ok ? u.href : "";
  } catch { return ""; }
}
function urlDomain(url) {
  try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return ""; }
}
function storeSearchUrl(platform, title) {
  const q = encodeURIComponent(title);
  if (platform === "Epic Games Store") return `https://store.epicgames.com/ja/browse?q=${q}&sortBy=relevancy&sortDir=DESC&count=40`;
  if (platform === "GOG") return `https://www.gog.com/games?query=${q}`;
  return `https://store.steampowered.com/search/?term=${q}`;
}
function otherStoreNames(item) {
  const norm = normTitle(item.title);
  const names = [];
  for (const g of [...state.giveaways, ...state.goingPaid]) {
    if (g.platform === item.platform || normTitle(g.title) !== norm) continue;
    const short = g.platform === "Epic Games Store" ? "Epic" : g.platform;
    if (!names.includes(short)) names.push(short);
  }
  return names;
}

// Search tolerant of spacing, punctuation, full/half width, and word order:
// every whitespace-separated token of the query (normalized the same way as
// titles) must appear somewhere in the normalized title.
function matchesQuery(title, query) {
  const tokens = query.normalize("NFKC").toLowerCase().split(/\s+/)
    .map((t) => t.replace(/[^\p{L}\p{N}]/gu, ""))
    .filter(Boolean);
  if (!tokens.length) return true;
  const haystack = normTitle(title);
  return tokens.every((t) => haystack.includes(t));
}

// Claimed state follows the title, not one platform copy: marking a game
// claimed on one store marks the same title on every other store too.
// Stored ids are "<platform>:<normalized title>", so a title is claimed if
// any stored id carries its normalized title.
function isClaimed(item) {
  if (state.claimed.has(item.id)) return true;
  const suffix = `:${normTitle(item.title)}`;
  for (const id of state.claimed) {
    if (id.endsWith(suffix)) return true;
  }
  return false;
}

function setClaimed(item, claimed) {
  const norm = normTitle(item.title);
  const copies = [...state.giveaways, ...state.goingPaid]
    .filter((g) => normTitle(g.title) === norm);
  if (claimed) {
    state.claimed.add(item.id);
    for (const copy of copies) state.claimed.add(copy.id);
  } else {
    const suffix = `:${norm}`;
    for (const id of [...state.claimed]) {
      if (id === item.id || id.endsWith(suffix)) state.claimed.delete(id);
    }
  }
  saveClaimed();
}

function isNoiseTitle(title) {
  // Starter packs / DLC / in-game currency are not game giveaways.
  return /\b(starter pack|dlc|season pass|currency|coins?|points? pack|skin|outfit)\b/i.test(title);
}

// Link straight to the store, never via cheapshark.com/redirect:
// CheapShark's Cloudflare blocks those navigations ("Sorry, you have
// been blocked"). Steam deals carry a steamAppID for a direct product
// page; every other store falls back to its title search page.
function dealUrl(d) {
  const q = encodeURIComponent(d.title);
  switch (String(d.storeID)) {
    case "1": // Steam
      return d.steamAppID
        ? `https://store.steampowered.com/app/${d.steamAppID}/`
        : `https://store.steampowered.com/search/?term=${q}`;
    case "7": // GOG
      return `https://www.gog.com/en/games?query=${q}`;
    case "25": // Epic Games Store
      return `https://store.epicgames.com/ja/browse?q=${q}&sortBy=relevancy&sortDir=DESC&count=40`;
    case "11": // Humble Store
      return `https://www.humblebundle.com/store/search?search=${q}`;
    case "15": // Fanatical
      return `https://www.fanatical.com/en/search?search=${q}`;
    case "13": // Ubisoft Store
      return `https://store.ubisoft.com/search?q=${q}`;
    case "8": // EA App
      return `https://store.ea.com/commerce/app/products?search=${q}`;
    default:
      return d.steamAppID
        ? `https://store.steampowered.com/app/${d.steamAppID}/`
        : `https://store.steampowered.com/search/?term=${q}`;
  }
}

async function fetchJson(url) {
  // A hung request must not leave the loading state on forever.
  const res = await fetch(url, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(20000),
  });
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
      url: dealUrl(d),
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
            url: safeExternalUrl(g.open_giveaway_url) || storeSearchUrl(label, title),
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
  // ホーム: giveaways + developer giveaways + going-paid, deduped by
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
      url: dealUrl(d),
      image: d.thumb || "",
    }));
}

/* ---------- rendering ---------- */

const $ = (sel) => document.querySelector(sel);

function formatCalendarDate(date, timeZone) {
  const parts = new Intl.DateTimeFormat("ja-JP", {
    timeZone,
    month: "numeric",
    day: "numeric",
    weekday: "short",
  }).formatToParts(date);
  const value = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${value.month}月${value.day}日（${value.weekday}）`;
}

function formatDeadline(date) {
  if (!date) return "期限はストアで確認";
  // GamerPower gives a calendar date rather than a dependable claim time,
  // so the UI intentionally shows the date without inventing an hour.
  return `${formatCalendarDate(date, "Asia/Tokyo")}まで`;
}

function formatGoingPaidDate(item) {
  if (!item.endDate) return "有料化日は告知で確認";
  // Date-only announcement: show the announced calendar date as-is.
  const date = formatCalendarDate(item.endDate, "UTC");
  return item.endDate.getTime() < Date.now()
    ? `有料化予定日（${date}）を過ぎています`
    : `有料化予定日：${date}`;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function icon(name, filled) {
  const node = el("span", filled ? "ms filled" : "ms", name);
  node.setAttribute("aria-hidden", "true");
  return node;
}

function storeMeta(platform) {
  const item = el("span", "meta-item store-meta");
  const dot = el("span", "store-dot");
  dot.dataset.store = platform;
  dot.setAttribute("aria-hidden", "true");
  item.append(dot, document.createTextNode(platform));
  return item;
}

function kindMeta(item) {
  const goingPaid = item.kind === "going-paid";
  const meta = el("span", `meta-item kind-meta${goingPaid ? " going-paid" : ""}`);
  meta.append(document.createTextNode(goingPaid ? "有料化予定" : "無料配布"));
  return meta;
}

function announcementLink(item, extraClass = "") {
  const ann = el("a", `announcement-link ${extraClass}`.trim());
  ann.append(icon("campaign"),
    el("span", "announcement-label", "告知を見る"),
    el("span", "announcement-domain", `（${urlDomain(item.announcementUrl)}）`));
  ann.href = safeExternalUrl(item.announcementUrl);
  ann.target = "_blank";
  ann.rel = "noopener noreferrer";
  ann.setAttribute("aria-label", `告知を見る（${urlDomain(item.announcementUrl)}）：${item.title}（新しいタブで開く）`);
  return ann;
}

function metaSeparator() {
  const sep = el("span", "meta-separator", "·");
  sep.setAttribute("aria-hidden", "true");
  return sep;
}

function emptyState(iconName, text, actionLabel, onAction) {
  const box = el("div", "empty-state");
  box.append(icon(iconName), el("p", null, text));
  if (actionLabel && onAction) {
    const btn = el("button", "btn tonal", actionLabel);
    btn.type = "button";
    btn.addEventListener("click", onAction);
    box.append(btn);
  }
  return box;
}

function clearFreeFilters() {
  state.query = "";
  state.platform = "all";
  state.unclaimedOnly = false;
  const input = $("#search-input");
  input.value = "";
  $("#search-clear").hidden = true;
  $("#unclaimed-only").setAttribute("aria-pressed", "false");
  $("#hero").hidden = state.category === "sales";
  renderPlatformChips();
  renderAll();
  input.focus();
}

function announceList(containerId, text) {
  if (state.category !== containerId) return;
  const status = $("#list-status");
  if (status && status.textContent !== text) status.textContent = text;
}

function worthValue(item) {
  const m = String(item.worth || item.plannedPrice || "").match(/[\d.]+/);
  return m ? Number(m[0]) : 0;
}

function sortFree(items) {
  const sorted = [...items];
  // Title tiebreakers keep the order stable between renders.
  if (state.freeSort === "title") {
    sorted.sort((a, b) => a.title.localeCompare(b.title, "ja") ||
      a.platform.localeCompare(b.platform, "ja"));
  } else if (state.freeSort === "worth") {
    sorted.sort((a, b) => worthValue(b) - worthValue(a) ||
      a.title.localeCompare(b.title, "ja"));
  }
  // "deadline" keeps the fetch order (nearest deadline first).
  return sorted;
}

function isUrgent(item) {
  // Deadline warning (error roles): within 48 hours, or a going-paid date
  // that has already passed while the game may still be free.
  if (!item.endDate) return false;
  const diff = item.endDate.getTime() - Date.now();
  return item.kind === "going-paid" ? diff < 48 * 3600000 : diff >= 0 && diff < 48 * 3600000;
}

// Items currently visible per free category, for the bulk-claim button.
const visibleFree = { summary: [], giveaways: [], "going-paid": [] };

function renderFreeList(container, allItems, emptyText) {
  container.replaceChildren();
  const query = state.query.trim();
  const filtered = sortFree(allItems.filter((g) => {
    if (state.platform !== "all" && g.platform !== state.platform) return false;
    if (state.unclaimedOnly && isClaimed(g)) return false;
    if (query && !matchesQuery(g.title, query)) return false;
    return true;
  }));
  // Unclaimed first, claimed after, each keeping the chosen sort order.
  const items = [
    ...filtered.filter((g) => !isClaimed(g)),
    ...filtered.filter((g) => isClaimed(g)),
  ];
  visibleFree[container.id] = items;
  if (items.length === 0) {
    let message = emptyText;
    if (state.platform === "Amazon Luna") {
      message = "Amazon Lunaの配布はこのページでは取得できません。Prime Gamingで確認してください。";
    } else if (query) {
      message = `「${state.query.trim()}」に一致するタイトルはありません。`;
    } else if (state.unclaimedOnly && state.platform !== "all") {
      message = `${state.platform}の未受け取りタイトルはありません。`;
    } else if (state.unclaimedOnly) {
      message = "未受け取りのタイトルはありません。";
    } else if (state.platform !== "all") {
      message = `${state.platform}のタイトルはありません。`;
    }
    const filtered = Boolean(query) || state.platform !== "all" || state.unclaimedOnly;
    container.append(emptyState(query ? "search_off" : "card_giftcard", message,
      filtered ? "絞り込みを解除" : null, filtered ? clearFreeFilters : null));
    announceList(container.id, message);
    return 0;
  }
  const unclaimedItems = items.filter((g) => !isClaimed(g));
  const claimedItems = items.filter((g) => isClaimed(g));
  const showGroups = unclaimedItems.length > 0 && claimedItems.length > 0;
  let groupShown = "";
  for (const g of items) {
    const claimed = isClaimed(g);
    if (showGroups) {
      const group = claimed ? "claimed" : "unclaimed";
      if (group !== groupShown) {
        groupShown = group;
        const heading = el("h3", "group-heading");
        heading.append(
          icon(claimed ? "check_circle" : "card_giftcard", claimed),
          document.createTextNode(claimed ? "受け取り済み" : "未受け取り"),
          el("span", "group-count", `${claimed ? claimedItems.length : unclaimedItems.length}件`));
        container.append(heading);
      }
    }
    const goingPaid = g.kind === "going-paid";
    const card = el("article", `card${claimed ? " claimed" : ""}`);
    if (g.image) {
      const wrap = el("div", "thumb-wrap");
      const img = el("img", "thumb");
      img.src = g.image;
      img.alt = "";
      img.loading = "lazy";
      img.addEventListener("error", () => wrap.remove());
      wrap.append(img);
      card.append(wrap);
    }
    const body = el("div", "card-body");
    const meta = el("p", "meta-row");
    meta.append(storeMeta(g.platform));
    // The kind is only shown on ホーム, where both kinds are mixed.
    if (container.id === "summary") meta.append(metaSeparator(), kindMeta(g));
    body.append(meta);
    body.append(el("h3", null, g.title));

    const schedule = el("p",
      `schedule${claimed ? " claimed" : isUrgent(g) ? " urgent" : ""}`);
    const urgent = isUrgent(g) && !claimed;
    const scheduleIcon = goingPaid && !g.endDate
      ? "price_change" : urgent ? "alarm" : "schedule";
    const scheduleText = el("span", "schedule-main");
    for (const part of remainingTextParts(g)) {
      scheduleText.append(el("span", "schedule-part", part));
    }
    // Past or unknown dates are already stated in full by remainingTextParts;
    // only a future date gets the separator + calendar date. The separator
    // stays inside the date part so it never ends a line on its own.
    if (g.endDate && g.endDate.getTime() > Date.now()) {
      const date = goingPaid
        ? formatCalendarDate(g.endDate, "UTC") : formatDeadline(g.endDate);
      scheduleText.append(el("span", "schedule-part schedule-date", `・ ${date}`));
    }
    schedule.append(icon(scheduleIcon, urgent), scheduleText);
    body.append(schedule);

    if (goingPaid && g.plannedPrice) {
      const worth = el("p", "worth");
      worth.append(icon("paid"), document.createTextNode(`有料化後の予定価格：${g.plannedPrice}`));
      body.append(worth);
    } else if (g.worth) {
      const worth = el("p", "worth");
      worth.append(icon("paid"), document.createTextNode(`通常価格：${g.worth}`));
      body.append(worth);
    }

    const others = otherStoreNames(g);
    if (others.length) {
      const dup = el("button", "dup-line");
      dup.type = "button";
      dup.append(icon("storefront"),
        document.createTextNode(`他ストアでも配布中（${others.join("・")}）`));
      dup.setAttribute("aria-label", `他ストアでも配布中（${others.join("・")}）：${g.title}を表示`);
      dup.addEventListener("click", () => {
        state.query = g.title;
        const input = $("#search-input");
        if (input) input.value = g.title;
        $("#search-clear").hidden = false;
        $("#hero").hidden = true;
        renderAll();
      });
      body.append(dup);
    }

    if (goingPaid && safeExternalUrl(g.announcementUrl)) {
      body.append(announcementLink(g));
    }

    const actions = el("div", "actions");
    const link = el("a", `btn primary-action ${claimed ? "tonal" : "filled"}`);
    link.append(document.createTextNode(
      claimed ? "ストアで見る" : goingPaid ? "Steamで確認" : "ストアで受け取る"),
      icon("open_in_new"));
    link.href = safeExternalUrl(g.url) || storeSearchUrl(g.platform, g.title);
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.setAttribute("aria-label",
      claimed ? `ストアで見る：${g.title}（${g.platform}、新しいタブで開く）`
        : goingPaid ? `Steamで確認：${g.title}（新しいタブで開く）`
        : `ストアで受け取る：${g.title}（${g.platform}、新しいタブで開く）`);
    actions.append(link);
    const toggle = el("button", `btn outlined claim-toggle${claimed ? " claimed-toggle" : ""}`);
    toggle.type = "button";
    toggle.dataset.claimId = g.id;
    toggle.append(icon(claimed ? "check_circle" : "check", claimed),
      document.createTextNode(claimed ? "解除" : "受け取った"));
    toggle.setAttribute("aria-pressed", String(claimed));
    toggle.setAttribute("aria-label", claimed ? `解除：${g.title}の受け取り済みを解除` : `受け取った：${g.title}を受け取り済みにする`);
    toggle.addEventListener("click", () => {
      setClaimed(g, !isClaimed(g));
      renderAll();
      // Re-rendering drops focus; put it back on the same toggle.
      const again = document.querySelector(
        `#panel-${state.category} [data-claim-id="${CSS.escape(g.id)}"]`);
      if (again) again.focus();
    });
    actions.append(toggle);
    body.append(actions);
    card.append(body);
    container.append(card);
  }
  announceList(container.id, `${items.length}件を表示しています。`);
  return items.length;
}

function remainingText(item) {
  if (!item.endDate) {
    return item.kind === "going-paid"
      ? "有料化日は告知で確認"
      : "期限はストアで確認";
  }
  const diff = item.endDate.getTime() - Date.now();
  if (diff <= 0) {
    return item.kind === "going-paid"
      ? `有料化予定日（${formatCalendarDate(item.endDate, "UTC")}）を過ぎています`
      : `受け取り期限（${formatCalendarDate(item.endDate, "Asia/Tokyo")}）を過ぎています`;
  }
  const totalMinutes = Math.max(1, Math.ceil(diff / 60000));
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  let core;
  if (days >= 1) core = hours ? `あと${days}日${hours}時間` : `あと${days}日`;
  else if (hours >= 1) core = minutes ? `あと${hours}時間${minutes}分` : `あと${hours}時間`;
  else core = `あと${minutes}分`;
  return item.kind === "going-paid" ? `${core}で有料化予定` : core;
}
/* Split the schedule sentence into phrases that wrap as units, so a single
   trailing character never drops onto its own line. */
function remainingTextParts(item) {
  if (item.endDate && item.endDate.getTime() <= Date.now()) {
    const date = item.kind === "going-paid"
      ? formatCalendarDate(item.endDate, "UTC")
      : formatCalendarDate(item.endDate, "Asia/Tokyo");
    const subject = item.kind === "going-paid" ? "有料化予定日" : "受け取り期限";
    return [`${subject}（${date}）を`, "過ぎています"];
  }
  const text = remainingText(item);
  const goingPaid = text.match(/^(あと.+で)(有料化予定)$/);
  return goingPaid ? [goingPaid[1], goingPaid[2]] : [text];
}
function unclaimedCount(items) {
  return items.filter((g) => !isClaimed(g)).length;
}

function setBadge(id, count, label, navDetail) {
  const badge = document.getElementById(id);
  if (!badge) return;
  badge.hidden = count === 0;
  badge.textContent = count > 99 ? "99+" : String(count);
  const navItem = badge.closest(".nav-item");
  if (navItem) {
    const name = navItem.querySelector(".nav-label").textContent;
    const detail = navDetail || label || `未受け取り${count}件`;
    navItem.setAttribute("aria-label", count ? `${name}、${detail}` : name);
  }
}

function categoryItems() {
  if (state.category === "giveaways") return state.giveaways;
  if (state.category === "going-paid") return state.goingPaid;
  return summaryItems();
}
function renderStats() {
  const wrap = $("#summary-stats");
  wrap.replaceChildren();
  let stats;
  if (state.category === "sales") {
    stats = [
      ["sell", "セール", state.sales.length, ""],
      ["percent", "90%以上オフ", state.sales.filter(s => s.savings >= 90).length, ""],
      ["paid", "$5以下", state.sales.filter(s => s.salePrice <= 5).length, ""],
    ];
  } else {
    const items = categoryItems();
    const unclaimed = items.filter(g => !isClaimed(g));
    const soon = unclaimed.filter(g => {
      if (!g.endDate) return false;
      const diff = g.endDate.getTime() - Date.now();
      return diff >= 0 && diff < 86400000;
    }).length;
    stats = [
      ["card_giftcard", "未受け取り", unclaimed.length, ""],
      ["alarm", state.category === "going-paid" ? "有料化間近" : "期限間近",
        soon, soon ? "urgent" : ""],
      ["check_circle", "受け取り済み", items.length - unclaimed.length, ""],
    ];
  }
  for (const [ic, label, count, cls] of stats) {
    const stat = el("div", `summary-stat ${cls}`);
    const lab = el("p", "summary-label");
    lab.append(icon(ic, cls === "urgent"), document.createTextNode(label));
    stat.append(lab, el("p", "summary-count", String(count)));
    wrap.append(stat);
  }
}
function renderHero() {
  renderStats();
  const hero = $("#hero"); hero.replaceChildren();
  const items = categoryItems();
  const unclaimed = items.filter(g => !isClaimed(g));
  const dated = unclaimed.filter(g => g.endDate && g.endDate.getTime() > Date.now())
    .sort((x, y) => x.endDate - y.endDate || (x.kind === "going-paid") - (y.kind === "going-paid") || x.title.localeCompare(y.title, "ja"));
  const next = dated[0] || unclaimed[0];
  if (!next) {
    hero.className = "hero done-panel";
    const box = el("div", "done-inner");
    box.append(icon("check_circle", true), el("p", "done-title",
      items.length ? "すべて受け取り済みです" : "現在表示できる無料ゲームはありません"));
    if (items.length) {
      const future = items.filter(g => g.endDate && g.endDate.getTime() > Date.now())
        .sort((x, y) => x.endDate - y.endDate)[0];
      if (future) {
        box.append(el("p", "done-next", future.kind === "going-paid"
          ? `有料化予定日：${formatCalendarDate(future.endDate, "UTC")}・${future.title}`
          : `次の期限：${formatDeadline(future.endDate)}・${future.title}`));
      }
    }
    hero.append(box); return;
  }
  hero.className = "hero photo-hero";
  if (next.image) { const img = el("img", "hero-img"); img.src = next.image; img.alt = ""; img.addEventListener("error", () => img.remove()); hero.append(img); }
  hero.append(el("div", "hero-scrim"));
  const inner = el("div", "hero-inner");
  const meta = el("p", "meta-row hero-meta");
  meta.append(storeMeta(next.platform), metaSeparator(), kindMeta(next));
  inner.append(el("p", "hero-kicker", "期限が最も近い未受け取り"), meta,
    el("h2", "hero-title", next.title));
  const remain = el("p", "hero-remain");
  const remainText = el("span", "hero-remain-text");
  for (const part of remainingTextParts(next)) {
    remainText.append(el("span", "schedule-part", part));
  }
  remain.append(icon(isUrgent(next) ? "alarm" : "schedule", isUrgent(next)),
    remainText);
  inner.append(remain);
  if (next.endDate && next.endDate.getTime() > Date.now()) {
    inner.append(el("p", "hero-deadline",
      next.kind === "going-paid"
        ? `有料化予定日：${formatCalendarDate(next.endDate, "UTC")}`
        : `受け取り期限：${formatDeadline(next.endDate)}`));
  }
  if (next.kind === "going-paid" && safeExternalUrl(next.announcementUrl)) {
    inner.append(announcementLink(next, "hero-announcement"));
  }
  const actions = el("div", "actions");
  const link = el("a", "btn filled btn-m primary-action");
  link.append(document.createTextNode(
    next.kind === "going-paid" ? "Steamで確認" : "ストアで受け取る"),
    icon("open_in_new"));
  link.href = safeExternalUrl(next.url) || storeSearchUrl(next.platform, next.title); link.target = "_blank"; link.rel = "noopener noreferrer";
  link.setAttribute("aria-label",
    next.kind === "going-paid" ? `Steamで確認：${next.title}（新しいタブで開く）`
      : `ストアで受け取る：${next.title}（${next.platform}、新しいタブで開く）`);
  actions.append(link);
  const toggle = el("button", "btn hero-outline btn-m claim-toggle"); toggle.type = "button";
  toggle.dataset.claimId = next.id;
  toggle.append(icon("check"), document.createTextNode("受け取った"));
  toggle.setAttribute("aria-label", `受け取った：${next.title}を受け取り済みにする`);
  toggle.addEventListener("click", () => {
    setClaimed(next, true);
    renderAll();
    // Re-rendering drops focus; move it to the next hero action, or to a
    // stable control when everything is claimed.
    const again = document.querySelector("#hero .claim-toggle");
    const bulk = $("#bulk-claim-btn");
    (again || (!$("#bulk-bar").hidden ? bulk : $("#menu-btn"))).focus();
  });
  actions.append(toggle);
  inner.append(actions);
  hero.append(inner);
}
function renderFreeLists() {
  renderFreeList($("#summary"), summaryItems(),
    "現在表示できる無料ゲームはありません。");
  renderFreeList($("#giveaways"), state.giveaways,
    "現在表示できる無料配布はありません。");
  renderFreeList($("#going-paid"), state.goingPaid,
    "現在表示できる有料化予定の無料ゲームはありません。取得できなかった場合は、下のgg.dealsのリンクから確認してください。");
  setBadge("badge-summary", unclaimedCount(summaryItems()));
  setBadge("badge-giveaways", unclaimedCount(state.giveaways));
  setBadge("badge-going-paid", unclaimedCount(state.goingPaid));
  updatePlatformChipCounts();
  renderHero();
  renderBulkBar();
}

function renderBulkBar() {
  const bar = $("#bulk-bar");
  const visible = visibleFree[state.category] || [];
  const targets = visible.filter((g) => !isClaimed(g));
  bar.hidden = state.category === "sales" || targets.length < 2;
  $("#bulk-claim-label").textContent =
    `表示中の未受け取り${targets.length}件を受け取り済みにする`;
  $("#bulk-claim-btn").setAttribute("aria-label",
    `表示中の未受け取り${targets.length}件を受け取り済みにする`);
}

function renderGiveaways() {
  renderFreeLists();
}

function renderSales() {
  const container = $("#sales");
  container.replaceChildren();
  const query = state.query.trim();
  let items = state.sales.filter((s) => {
    if (state.salePrice && s.salePrice > state.salePrice) return false;
    if (state.saleStore !== "all" && s.platform !== state.saleStore) return false;
    if (query && !matchesQuery(s.title, query)) return false;
    return true;
  });
  if (state.salesSort === "discount") {
    items = [...items].sort((a, b) => b.savings - a.savings ||
      a.title.localeCompare(b.title, "ja"));
  } else if (state.salesSort === "price") {
    items = [...items].sort((a, b) => a.salePrice - b.salePrice ||
      a.title.localeCompare(b.title, "ja"));
  }
  else if (state.salesSort === "title") {
    items = [...items].sort((a, b) => a.title.localeCompare(b.title, "ja"));
  }
  // "rating" keeps the CheapShark deal-rating order from the fetch.
  setBadge("badge-sales", state.sales.length,
    `セール${state.sales.length}件`, `${state.sales.length}件`);
  renderStats();
  if (items.length === 0) {
    const message = query ? `「${state.query.trim()}」に一致するセールはありません。` : "条件に合うセールはありません。";
    const filtered = Boolean(query) || state.saleStore !== "all" || state.salePrice !== 0;
    container.append(emptyState(query ? "search_off" : "sell", message,
      filtered ? "絞り込みを解除" : null,
      filtered ? () => {
        state.query = "";
        state.saleStore = "all";
        state.salePrice = 0;
        const input = $("#search-input");
        input.value = "";
        $("#search-clear").hidden = true;
        renderSaleStoreChips();
        renderSales();
        input.focus();
      } : null));
    announceList("sales", message);
    return;
  }
  announceList("sales", `${items.length}件を表示しています。`);
  for (const s of items) {
    const card = el("article", "card sale-row");
    if (s.image) {
      const wrap = el("div", "thumb-wrap");
      const img = el("img", "thumb");
      img.src = s.image;
      img.alt = "";
      img.loading = "lazy";
      img.addEventListener("error", () => wrap.remove());
      wrap.append(img);
      card.append(wrap);
    }
    const body = el("div", "card-body");
    const meta = el("p", "meta-row");
    meta.append(storeMeta(s.platform));
    if (s.steamRating) {
      const rating = el("span", "meta-item rating-meta");
      const star = icon("star", true);
      rating.append(star, document.createTextNode(`Steam評価 ${s.steamRating}%`));
      meta.append(metaSeparator(), rating);
    }
    body.append(meta, el("h3", null, s.title));
    const price = el("p", "price");
    const off = el("span", `discount${s.savings >= 90 ? " hot" : ""}`,
      `${s.savings}%オフ`);
    price.append(
      el("span", "now", `$${s.salePrice.toFixed(2)}`),
      el("span", "was", `$${s.normalPrice.toFixed(2)}`),
      off
    );
    body.append(price);
    const actions = el("div", "actions");
    const link = el("a", "btn filled primary-action");
    link.append(document.createTextNode("ストアで見る"), icon("open_in_new"));
    link.href = s.url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.setAttribute("aria-label", `ストアで見る：${s.title}（${s.platform}、新しいタブで開く）`);
    actions.append(link);
    body.append(actions);
    card.append(body);
    container.append(card);
  }
}

function makeChip(label, pressed, onClick, opts = {}) {
  const chip = el("button", "chip"); chip.type = "button";
  chip.setAttribute("aria-pressed", String(pressed));
  const check = icon("check"); check.classList.add("chip-check"); chip.append(check);
  if (opts.store) { const dot = el("span", "store-dot"); dot.dataset.store = opts.store; dot.setAttribute("aria-hidden", "true"); chip.append(dot); }
  chip.append(el("span", null, label));
  // Counts stay in the aria-label only; the visible count is already shown
  // by the navigation badges and the summary statistics.
  if (opts.key) chip.dataset.chipKey = opts.key;
  chip.setAttribute("aria-label",
    opts.countLabel || (opts.count != null ? `${label} ${opts.count}件` : label));
  chip.addEventListener("click", onClick);
  return chip;
}
function reducedMotion() {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}
/* Keep the selected chip visible and fade whichever edge can scroll. */
function syncChipsRow() {
  const row = $("#chips-row");
  const updateFade = () => {
    const max = row.scrollWidth - row.clientWidth;
    const fadeLeft = row.scrollLeft > 4;
    const fadeRight = row.scrollLeft < max - 4;
    row.classList.toggle("fade-left", fadeLeft);
    row.classList.toggle("fade-right", fadeRight);
    // Size each fade to the chip actually cut by that edge, so its label
    // fades out as a whole instead of showing a fragment of text.
    const rowRect = row.getBoundingClientRect();
    const chips = [...row.querySelectorAll(".chip")].filter((chip) => !chip.hidden);
    const partialWidth = (side) => {
      const chip = chips.find((candidate) => {
        const rect = candidate.getBoundingClientRect();
        return side === "right"
          ? rect.left < rowRect.right - 2 && rect.right > rowRect.right + 2
          : rect.right > rowRect.left + 2 && rect.left < rowRect.left - 2;
      });
      if (!chip) return 24;
      const rect = chip.getBoundingClientRect();
      return side === "right" ? rowRect.right - rect.left : rect.right - rowRect.left;
    };
    const stops = [];
    if (fadeLeft) {
      const visible = partialWidth("left");
      stops.push("transparent 0", `black ${Math.round(visible + 16)}px`);
    } else {
      stops.push("black 0");
    }
    if (fadeRight) {
      const visible = partialWidth("right");
      stops.push(
        `black calc(100% - ${Math.round(visible + 16)}px)`,
        `transparent calc(100% - ${Math.max(0, Math.round(visible - 16))}px)`);
    } else {
      stops.push("black 100%");
    }
    const mask = `linear-gradient(to right, ${stops.join(", ")})`;
    row.style.maskImage = mask;
    row.style.webkitMaskImage = mask;
  };
  if (!row.dataset.fadeBound) {
    row.dataset.fadeBound = "1";
    row.addEventListener("scroll", updateFade, { passive: true });
    window.addEventListener("resize", updateFade);
  }
  requestAnimationFrame(() => {
    const selected = row.querySelector('.chip[aria-pressed="true"]:not([hidden])');
    if (selected) {
      const left = selected.offsetLeft - row.offsetLeft;
      const right = left + selected.offsetWidth;
      if (left < row.scrollLeft) row.scrollTo({ left: Math.max(0, left - 4), behavior: reducedMotion() ? "auto" : "smooth" });
      else if (right > row.scrollLeft + row.clientWidth) {
        row.scrollTo({ left: right - row.clientWidth + 4, behavior: reducedMotion() ? "auto" : "smooth" });
      }
    }
    updateFade();
  });
}
function renderPlatformChips() {
  const restoreFocus = captureFocus();
  const wrap = $("#platform-chips"); wrap.replaceChildren();
  const items = categoryItems();
  const counts = {};
  for (const g of items) if (!isClaimed(g)) counts[g.platform] = (counts[g.platform] || 0) + 1;
  const platforms = ["all", "Epic Games Store", "Steam", "Amazon Luna", "GOG"];
  for (const platform of platforms) {
    const label = platform === "all" ? "すべて"
      : platform === "Epic Games Store" ? "Epic" : platform;
    const count = platform === "all" ? unclaimedCount(items) : (counts[platform] || 0);
    wrap.append(makeChip(label, state.platform === platform, () => {
      state.platform = platform; renderPlatformChips(); renderGiveaways();
    }, {
      store: platform === "all" ? null : platform,
      count,
      key: platform,
      countLabel: `${label}、未受け取り${count}件`,
    }));
  }
  syncChipsRow();
  restoreFocus();
}
function updatePlatformChipCounts() {
  const items = categoryItems();
  const counts = {};
  for (const g of items) {
    if (!isClaimed(g)) counts[g.platform] = (counts[g.platform] || 0) + 1;
  }
  document.querySelectorAll("#platform-chips .chip[data-chip-key]").forEach((chip) => {
    const platform = chip.dataset.chipKey;
    const label = platform === "all" ? "すべて"
      : platform === "Epic Games Store" ? "Epic" : platform;
    const count = platform === "all" ? unclaimedCount(items) : (counts[platform] || 0);
    chip.setAttribute("aria-label", `${label}、未受け取り${count}件`);
  });
}
function renderSaleStoreChips() {
  const restoreFocus = captureFocus();
  const wrap = $("#sale-chips"); wrap.replaceChildren();
  for (const price of [0, 5, 10, 20]) {
    const label = price === 0 ? "価格上限なし" : `$${price}以下`;
    wrap.append(makeChip(label, state.salePrice === price, () => {
      state.salePrice = price; renderSaleStoreChips(); renderSales();
    }, { key: `price-${price}` }));
  }
  wrap.append(el("span", "chips-divider"));
  const stores = [...new Set(state.sales.map(s => s.platform))].sort();
  if (!stores.includes(state.saleStore)) state.saleStore = "all";
  for (const store of ["all", ...stores]) {
    const count = store === "all" ? state.sales.length : state.sales.filter(s => s.platform === store).length;
    wrap.append(makeChip(store === "all" ? "すべて" : store, state.saleStore === store, () => {
      state.saleStore = store; renderSaleStoreChips(); renderSales();
    }, {
      key: `store-${store}`,
      store: store === "all" ? null : store,
      count,
      countLabel: `${store === "all" ? "すべて" : store}、${count}件`,
    }));
  }
  syncChipsRow();
  restoreFocus();
}
function renderUpdated() {
  const elUpdated = $("#last-updated");
  if (!state.updatedAt) {
    elUpdated.textContent = "";
    return;
  }
  const parts = new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo", month: "numeric", day: "numeric",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(state.updatedAt);
  const value = Object.fromEntries(parts.map(part => [part.type, part.value]));
  elUpdated.textContent = `${value.month}/${value.day} ${value.hour}:${value.minute}更新`;
}

/* Re-rendering replaces list/chip nodes; if focus was inside one, put it
 * back on the equivalent control instead of dropping it to <body>.
 * This also covers the periodic re-render while the user is tabbing. */
function captureFocus() {
  const ae = document.activeElement;
  if (!ae || ae === document.body) return () => {};
  const zone = ae.closest(
    "#summary, #giveaways, #going-paid, #sales, #hero," +
    " #platform-chips, #sale-chips, #source-list");
  if (!zone) return () => {};
  const claimId = ae.dataset ? ae.dataset.claimId : null;
  const chipKey = ae.dataset ? ae.dataset.chipKey : null;
  const label = ae.getAttribute ? ae.getAttribute("aria-label") : null;
  const zoneId = zone.id;
  return () => {
    if (ae.isConnected) return;
    const root = document.getElementById(zoneId);
    if (!root) return;
    let target = null;
    if (claimId) {
      target = root.querySelector(`[data-claim-id="${CSS.escape(claimId)}"]`);
    }
    if (!target && chipKey) {
      target = root.querySelector(`[data-chip-key="${CSS.escape(chipKey)}"]`);
    }
    if (!target && label) {
      target = [...root.querySelectorAll("[aria-label]")]
        .find((node) => node.getAttribute("aria-label") === label);
    }
    if (target) target.focus({ preventScroll: true });
  };
}

function renderAll() {
  const restoreFocus = captureFocus();
  renderFreeLists();
  renderSales();
  restoreFocus();
}

/* ---------- toast ---------- */

let toastTimer = null;
let toastUndo = null;
function showToast(message, undo, iconName = "cloud_off") {
  const toast = $("#toast");
  $("#toast-icon").textContent = iconName;
  $("#toast-text").textContent = message;
  toastUndo = undo || null;
  $("#toast-action").hidden = !toastUndo;
  toast.hidden = false;
  requestAnimationFrame(() => toast.classList.add("show"));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, 9000);
}
function hideToast() {
  const toast = $("#toast");
  const hadFocus = toast.contains(document.activeElement);
  toast.classList.remove("show");
  toastUndo = null;
  clearTimeout(toastTimer);
  setTimeout(() => {
    toast.hidden = true;
    if (hadFocus) {
      const bulk = $("#bulk-claim-btn");
      (!$("#bulk-bar").hidden ? bulk : $("#menu-btn")).focus();
    }
  }, 300);
}
{
  const toast = $("#toast");
  const pause = () => clearTimeout(toastTimer);
  const resume = () => {
    if (toast.hidden) return;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(hideToast, 9000);
  };
  toast.addEventListener("mouseenter", pause);
  toast.addEventListener("mouseleave", resume);
  toast.addEventListener("focusin", pause);
  toast.addEventListener("focusout", (e) => {
    if (!toast.contains(e.relatedTarget)) resume();
  });
}
$("#toast-close").addEventListener("click", hideToast);
$("#toast-action").addEventListener("click", () => {
  const undo = toastUndo;
  hideToast();
  if (undo) undo();
});

/* ---------- data loading ---------- */

const SOURCE_DEFS = [
  ["cheapsharkFree", "無料配布（CheapShark）"],
  ["gamerpower", "無料配布（GamerPower）"],
  ["goingPaid", "Steam・有料化予定"],
  ["sales", "セール・格安キー（CheapShark）"],
];
function formatSourceTime(date) {
  const parts = new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo", month: "numeric", day: "numeric", weekday: "short",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(date);
  const v = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  return `${v.month}月${v.day}日（${v.weekday}）${v.hour}:${v.minute}`;
}
function sourceState(info) {
  if (!info || info.status === "未確認") return "unknown";
  if (info.status === "正常") return "ok";
  if (String(info.status || "").startsWith("取得失敗")) return "failed";
  return "unknown";
}
function sourceCounts() {
  const counts = { ok: 0, failed: 0, unknown: 0 };
  for (const [key] of SOURCE_DEFS) counts[sourceState(state.sources[key])] += 1;
  return counts;
}
function sourceSummaryText(counts = sourceCounts()) {
  if (state.refreshing) return "更新中";
  if (counts.failed && counts.unknown) {
    return `取得失敗 ${counts.failed}件・未確認 ${counts.unknown}件`;
  }
  if (counts.failed) return `取得失敗 ${counts.failed}件`;
  if (counts.unknown) return `未確認 ${counts.unknown}件`;
  return `${SOURCE_DEFS.length}件とも正常`;
}
function renderSourceSummary(counts) {
  const wrap = $("#source-summary");
  if (!wrap) return;
  wrap.replaceChildren();
  const stats = [
    ["check_circle", "正常", counts.ok, "ok"],
    ["error", "取得失敗", counts.failed, counts.failed ? "failed" : ""],
    ["help", "未確認", counts.unknown, counts.unknown ? "unknown" : ""],
  ];
  for (const [iconName, label, count, cls] of stats) {
    const stat = el("div", `summary-stat ${cls}`);
    const lab = el("p", "summary-label");
    lab.append(icon(iconName, cls === "failed" || cls === "ok"),
      document.createTextNode(label));
    stat.append(lab, el("p", "summary-count", String(count)));
    wrap.append(stat);
  }
}
function renderSources() {
  const counts = sourceCounts();
  const summary = sourceSummaryText(counts);
  const summaryText = $("#sources-log-summary-text");
  const summaryIcon = $("#sources-log-summary-icon");
  const summaryWrap = $("#sources-log-summary");
  const logButton = $("#sources-log-btn");
  if (summaryText) summaryText.textContent = summary;
  if (summaryIcon) {
    summaryIcon.textContent = state.refreshing ? "refresh"
      : counts.failed ? "error" : counts.unknown ? "help" : "check_circle";
    summaryIcon.classList.toggle("filled", !state.refreshing);
    summaryIcon.classList.toggle("spinning", state.refreshing);
  }
  if (summaryWrap) {
    summaryWrap.className = `drawer-nav-summary${
      counts.failed && !state.refreshing ? " failed" : ""}`;
  }
  if (logButton) {
    logButton.setAttribute("aria-label", `情報源のログを開く、${summary}`);
  }
  renderSourceSummary(counts);

  const list = $("#source-list");
  if (!list) return;
  list.replaceChildren();
  if (!SOURCE_DEFS.length) {
    const item = el("li", "source-empty");
    item.append(emptyState("receipt_long", "表示できる情報源はありません。"));
    list.append(item);
    return;
  }
  const statusIcons = { ok: "check_circle", failed: "error", unknown: "help" };
  for (const [key, label] of SOURCE_DEFS) {
    const info = state.sources[key];
    const kind = sourceState(info);
    const row = el("li", `source-row ${kind}`);
    const head = el("div", "source-head");
    const status = el("p", `source-status ${kind}`);
    status.append(icon(statusIcons[kind], kind !== "unknown"),
      document.createTextNode(info ? info.status : "未確認"));
    head.append(el("h3", "source-name", label), status);
    const reason = info ? info.reason : "まだ取得結果がありません。";
    const lastSuccess = info && info.lastSuccess
      ? formatSourceTime(new Date(info.lastSuccess)) : "なし";
    row.append(head,
      el("p", "source-detail", reason),
      el("p", "source-meta", `最終成功：${lastSuccess}`));
    list.append(row);
  }
}
function markSource(key, ok, hasPrevious) {
  const prev = state.sources[key] || {};
  state.sources[key] = ok
    ? { status: "正常", reason: "直近の取得に成功しています。", lastSuccess: new Date().toISOString() }
    : {
        status: hasPrevious ? "取得失敗のため前回分を表示中" : "未確認",
        reason: hasPrevious
          ? "直近の取得に失敗したため、前回分を残しています。"
          : "取得に失敗し、前回分もありません。",
        lastSuccess: prev.lastSuccess || null,
      };
}

function saveCache() {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify({
      giveaways: state.giveaways,
      goingPaid: state.goingPaid,
      sales: state.sales,
      updatedAt: state.updatedAt ? state.updatedAt.toISOString() : null,
      sources: state.sources,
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
    state.sources = cache.sources || {};
    return state.giveaways.length > 0 || state.goingPaid.length > 0 || state.sales.length > 0;
  } catch {
    return false;
  }
}

async function refresh() {
  if (state.refreshing) return;
  state.refreshing = true;
  const btn = $("#refresh-btn");
  const logBtn = $("#sources-refresh-btn");
  const logStatus = $("#sources-refresh-status");
  btn.setAttribute("aria-disabled", "true");
  btn.classList.add("loading");
  btn.setAttribute("aria-busy", "true");
  btn.setAttribute("aria-label", "情報を更新中");
  btn.querySelector(".refresh-label").textContent = "更新中";
  if (logBtn) {
    logBtn.setAttribute("aria-disabled", "true");
    logBtn.classList.add("loading");
    logBtn.setAttribute("aria-busy", "true");
    logBtn.setAttribute("aria-label", "情報源を更新中");
    logBtn.querySelector(".sources-refresh-label").textContent = "更新中";
  }
  if (logStatus) logStatus.textContent = "情報源を更新しています。";
  $("#sources-log-panel").setAttribute("aria-busy", "true");
  $("#wavy-progress").hidden = false;
  renderSources();
  const errors = [];

  const [csFree, gp, goingPaid, sales] = await Promise.allSettled([
    fetchCheapSharkFree(),
    fetchGamerPower(),
    fetchGoingPaid(),
    fetchSales(),
  ]);

  const giveawayItems = [];
  markSource("cheapsharkFree", csFree.status === "fulfilled", state.giveaways.length > 0);
  markSource("gamerpower", gp.status === "fulfilled", state.giveaways.length > 0);
  markSource("goingPaid", goingPaid.status === "fulfilled", state.goingPaid.length > 0);
  markSource("sales", sales.status === "fulfilled", state.sales.length > 0);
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

  if (errors.length) {
    showToast(
      `取得に失敗した情報源：${errors.join("、")}。前回取得分を表示している場合があります。`);
  }
  state.refreshing = false;
  btn.removeAttribute("aria-disabled");
  btn.classList.remove("loading");
  btn.removeAttribute("aria-busy");
  btn.setAttribute("aria-label", "情報を今すぐ更新");
  btn.querySelector(".refresh-label").textContent = "更新";
  if (logBtn) {
    logBtn.removeAttribute("aria-disabled");
    logBtn.classList.remove("loading");
    logBtn.removeAttribute("aria-busy");
    logBtn.setAttribute("aria-label", "情報源を今すぐ更新");
    logBtn.querySelector(".sources-refresh-label").textContent = "更新";
  }
  if (logStatus) {
    logStatus.textContent = errors.length
      ? "更新が終わりました。取得に失敗した情報源があります。"
      : "更新が終わりました。";
  }
  $("#sources-log-panel").removeAttribute("aria-busy");
  $("#wavy-progress").hidden = true;
  const restoreFocus = captureFocus();
  renderGiveaways();
  renderSaleStoreChips();
  renderSales();
  renderUpdated();
  renderSources();
  restoreFocus();
}

/* ---------- theme ---------- */

const THEME_KEY = "free-games-theme-v1";
const THEME_COLORS = [
  ["magenta", "マゼンタ", "#ca218c"],
  ["red", "レッド", "#d72329"],
  ["orange", "オレンジ", "#b6500c"],
  ["amber", "アンバー", "#936406"],
  ["yellow", "イエロー", "#796e06"],
  ["lime", "ライム", "#56781c"],
  ["green", "グリーン", "#217d40"],
  ["teal", "ティール", "#197b6e"],
  ["cyan", "シアン", "#107793"],
  ["blue", "ブルー", "#1c67e9"],
  ["purple", "パープル", "#8345d3"],
  ["brown", "ブラウン", "#98623e"],
];
const theme = {
  color: document.documentElement.dataset.themeColor || "blue",
  mode: document.documentElement.dataset.modePref || "auto",
};
const darkQuery = window.matchMedia("(prefers-color-scheme: dark)");

function applyTheme() {
  const root = document.documentElement;
  root.dataset.themeColor = theme.color;
  root.dataset.modePref = theme.mode;
  root.dataset.mode =
    theme.mode === "dark" || (theme.mode === "auto" && darkQuery.matches)
      ? "dark" : "light";
  try {
    localStorage.setItem(THEME_KEY, JSON.stringify(theme));
  } catch { /* storage unavailable */ }
  document.querySelectorAll("#swatches .swatch").forEach((sw) =>
    sw.setAttribute("aria-pressed", String(sw.dataset.color === theme.color)));
  document.querySelectorAll("#mode-segmented button").forEach((btn) =>
    btn.setAttribute("aria-pressed", String(btn.dataset.modePref === theme.mode)));
  const entry = THEME_COLORS.find(([key]) => key === theme.color);
  $("#theme-color-name").textContent = entry ? `選択中：${entry[1]}` : "";
  // Keep the browser chrome in step with the surface color.
  const surface = getComputedStyle(root)
    .getPropertyValue("--md-sys-color-surface").trim();
  if (surface) {
    document.querySelector('meta[name="theme-color"]').setAttribute("content", surface);
  }
}

function renderSwatches() {
  const wrap = $("#swatches");
  wrap.replaceChildren();
  for (const [key, label, hex] of THEME_COLORS) {
    const btn = el("button", "swatch");
    btn.type = "button";
    btn.dataset.color = key;
    btn.setAttribute("aria-pressed", String(theme.color === key));
    btn.setAttribute("aria-label", `テーマカラー：${label}`);
    const dot = el("span", "swatch-dot");
    dot.style.background = hex;
    dot.append(icon("check"));
    btn.append(dot);
    btn.addEventListener("click", () => {
      theme.color = key;
      applyTheme();
    });
    wrap.append(btn);
  }
}
renderSwatches();
document.querySelectorAll("#mode-segmented button").forEach((btn) => {
  btn.addEventListener("click", () => {
    theme.mode = btn.dataset.modePref;
    applyTheme();
  });
});
darkQuery.addEventListener("change", () => {
  if (theme.mode === "auto") applyTheme();
});
applyTheme();

/* ---------- drawer ---------- */

let drawerReturnFocus = null;
let drawerCloseTimer = null;
function openDrawer() {
  drawerReturnFocus = document.activeElement;
  const drawer = $("#drawer");
  const scrim = $("#scrim");
  clearTimeout(drawerCloseTimer);
  drawer.hidden = false;
  drawer.inert = false;
  scrim.hidden = false;
  requestAnimationFrame(() => {
    drawer.classList.add("open");
    scrim.classList.add("open");
    $("#drawer-close").focus();
  });
}
function closeDrawer(options = {}) {
  const drawer = $("#drawer");
  const scrim = $("#scrim");
  drawer.classList.remove("open");
  drawer.inert = true;
  scrim.classList.remove("open");
  clearTimeout(drawerCloseTimer);
  if (options.immediate) {
    drawer.hidden = true;
    scrim.hidden = true;
  } else {
    drawerCloseTimer = setTimeout(() => {
      drawer.hidden = true;
      scrim.hidden = true;
    }, 320);
  }
  if (options.returnFocus !== false && drawerReturnFocus) {
    drawerReturnFocus.focus();
  }
}
$("#menu-btn").addEventListener("click", openDrawer);
$("#drawer-close").addEventListener("click", closeDrawer);
$("#scrim").addEventListener("click", closeDrawer);
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !$("#drawer").hidden) closeDrawer();
});
$("#drawer").addEventListener("keydown", (e) => {
  // Keep Tab inside the modal drawer.
  if (e.key !== "Tab") return;
  const focusable = [...$("#drawer").querySelectorAll(
    'button, a[href], select, input, [tabindex]:not([tabindex="-1"])')]
    .filter((node) => !node.disabled && node.offsetParent !== null);
  if (!focusable.length) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (e.shiftKey && document.activeElement === first) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && document.activeElement === last) {
    e.preventDefault();
    first.focus();
  }
});

/* ---------- init ---------- */

const SORT_OPTIONS = {
  free: [
    ["deadline", "期限が近い順"],
    ["title", "タイトル順"],
    ["worth", "通常価格が高い順"],
  ],
  sales: [
    ["rating", "おすすめ順"],
    ["discount", "割引率が高い順"],
    ["price", "価格が安い順"],
    ["title", "タイトル順"],
  ],
};

function renderSortOptions() {
  const select = $("#sort-select");
  const kind = state.category === "sales" ? "sales" : "free";
  select.replaceChildren();
  for (const [value, label] of SORT_OPTIONS[kind]) {
    select.append(new Option(label, value));
  }
  select.value = kind === "sales" ? state.salesSort : state.freeSort;
  const current = SORT_OPTIONS[kind].find(([v]) => v === select.value);
  select.setAttribute("aria-label", `並び順：${current ? current[1] : ""}`);
  select.title = `並び順：${current ? current[1] : ""}`;
}

let sourcesLogReturn = { category: "summary", scrollY: 0, focusId: "menu-btn" };
let sourcesLogHistoryEntry = false;

function categoryUrl() {
  return `${location.pathname}${location.search}`;
}
function showSourcesLog(options = {}) {
  if (state.view === "sources-log") return;
  if (options.captureReturn !== false) {
    sourcesLogReturn = {
      category: state.category,
      scrollY: window.scrollY,
      focusId: drawerReturnFocus && drawerReturnFocus.id
        ? drawerReturnFocus.id : "menu-btn",
    };
  }
  state.view = "sources-log";
  $("#category-view").hidden = true;
  $("#sources-log-panel").hidden = false;
  document.querySelectorAll("#category-nav .nav-item").forEach((item) => {
    item.removeAttribute("aria-current");
  });
  renderSources();
  window.scrollTo({ top: 0, behavior: "auto" });
  if (options.focus !== false) {
    $("#sources-log-heading").focus({ preventScroll: true });
  }
}
function showCategoryView(category, options = {}) {
  setCategory(category);
  const scrollY = options.scrollY || 0;
  requestAnimationFrame(() => {
    window.scrollTo({ top: scrollY, behavior: "auto" });
    if (options.focusId) {
      const target = document.getElementById(options.focusId);
      if (target) target.focus({ preventScroll: true });
    }
  });
}
function openSourcesLog() {
  const returnCategory = state.category;
  const returnScrollY = window.scrollY;
  history.pushState({
    view: "sources-log",
    returnCategory,
    returnScrollY,
  }, "", "#sources-log");
  sourcesLogHistoryEntry = true;
  closeDrawer({ immediate: true, returnFocus: false });
  showSourcesLog();
}
function closeSourcesLog() {
  if (sourcesLogHistoryEntry && location.hash === "#sources-log") {
    history.back();
    return;
  }
  history.replaceState({
    view: "category",
    category: sourcesLogReturn.category,
    scrollY: sourcesLogReturn.scrollY,
  }, "", categoryUrl());
  showCategoryView(sourcesLogReturn.category, {
    scrollY: sourcesLogReturn.scrollY,
    focusId: sourcesLogReturn.focusId || "menu-btn",
  });
}
function navigateCategory(category) {
  if (state.view !== "sources-log") {
    setCategory(category);
    return;
  }
  history.pushState({ view: "category", category, scrollY: 0 }, "", categoryUrl());
  sourcesLogHistoryEntry = false;
  showCategoryView(category, { scrollY: 0 });
}
function syncViewFromLocation(event) {
  if (location.hash === "#sources-log") {
    if (state.view === "sources-log") return;
    const historyState = event && event.state;
    if (historyState && historyState.returnCategory) {
      sourcesLogReturn = {
        category: historyState.returnCategory,
        scrollY: historyState.returnScrollY || 0,
        focusId: "menu-btn",
      };
      sourcesLogHistoryEntry = true;
      showSourcesLog({ captureReturn: false });
    } else {
      sourcesLogHistoryEntry = true;
      showSourcesLog();
    }
    return;
  }
  if (state.view !== "sources-log") return;
  const historyState = event && event.state;
  const category = historyState && historyState.category
    ? historyState.category : sourcesLogReturn.category;
  const scrollY = historyState && typeof historyState.scrollY === "number"
    ? historyState.scrollY : sourcesLogReturn.scrollY;
  sourcesLogHistoryEntry = false;
  showCategoryView(category, {
    scrollY,
    focusId: sourcesLogReturn.focusId || "menu-btn",
  });
}

function setCategory(category) {
  const changed = state.category !== category;
  state.category = category;
  state.view = "category";
  $("#category-view").hidden = false;
  $("#sources-log-panel").hidden = true;
  document.querySelectorAll("#category-nav .nav-item").forEach((item) => {
    if (item.dataset.category === category) item.setAttribute("aria-current", "page");
    else item.removeAttribute("aria-current");
  });
  for (const name of ["summary", "giveaways", "going-paid", "sales"]) {
    document.getElementById(`panel-${name}`).hidden = name !== category;
  }
  const isSales = category === "sales";
  // The deadline hero steps aside while searching, so results come first.
  $("#hero").hidden = isSales || Boolean(state.query.trim());
  $("#platform-chips").hidden = isSales;
  $("#sale-chips").hidden = !isSales;
  // The app bar keeps the product name; the section heading below names
  // the current category, so the same word is not repeated twice.
  renderPlatformChips();
  $("#unclaimed-only").hidden = isSales;
  renderSortOptions();
  renderBulkBar();
  renderHero();
  if (changed && !reducedMotion()) {
    const panel = document.getElementById(`panel-${category}`);
    panel.classList.remove("panel-enter");
    void panel.offsetWidth;
    panel.classList.add("panel-enter");
    panel.addEventListener("animationend",
      () => panel.classList.remove("panel-enter"), { once: true });
  }
}
document.querySelectorAll("#category-nav .nav-item").forEach((item) => {
  item.addEventListener("click", () => navigateCategory(item.dataset.category));
});
$("#sources-log-btn").addEventListener("click", openSourcesLog);
$("#sources-back-btn").addEventListener("click", closeSourcesLog);
$("#sources-refresh-btn").addEventListener("click", refresh);
window.addEventListener("popstate", syncViewFromLocation);
window.addEventListener("hashchange", syncViewFromLocation);
$("#unclaimed-only").addEventListener("click", (e) => {
  state.unclaimedOnly = !state.unclaimedOnly;
  e.currentTarget.setAttribute("aria-pressed", String(state.unclaimedOnly));
  renderGiveaways();
});
$("#search-input").addEventListener("input", (e) => {
  state.query = e.target.value;
  $("#search-clear").hidden = !e.target.value;
  $("#hero").hidden = state.category === "sales" || Boolean(state.query.trim());
  renderAll();
});
$("#search-clear").addEventListener("click", () => {
  const input = $("#search-input");
  input.value = "";
  state.query = "";
  $("#search-clear").hidden = true;
  $("#hero").hidden = state.category === "sales";
  renderAll();
  input.focus();
});
$("#bulk-claim-btn").addEventListener("click", () => {
  const targets = (visibleFree[state.category] || []).filter((g) => !isClaimed(g));
  if (!targets.length) return;
  const before = new Set(state.claimed);
  for (const g of targets) setClaimed(g, true);
  renderAll();
  showToast(`${targets.length}件を受け取り済みにしました`, () => {
    state.claimed = before;
    saveClaimed();
    renderAll();
  }, "check_circle");
});
$("#sort-select").addEventListener("change", (e) => {
  if (state.category === "sales") {
    state.salesSort = e.target.value;
    renderSales();
  } else {
    state.freeSort = e.target.value;
    renderGiveaways();
  }
  renderSortOptions();
});
$("#refresh-btn").addEventListener("click", refresh);

/* Dock the toolbar shape once it sticks under the app bar. */
{
  const toolbar = $("#toolbar");
  let ticking = false;
  const syncToolbarDock = () => {
    ticking = false;
    const appBarH = document.querySelector(".app-bar").offsetHeight || 64;
    toolbar.classList.toggle("is-stuck",
      toolbar.getBoundingClientRect().top <= appBarH + 0.5);
  };
  const queueSync = () => {
    if (!ticking) { ticking = true; requestAnimationFrame(syncToolbarDock); }
  };
  window.addEventListener("scroll", queueSync, { passive: true });
  window.addEventListener("resize", queueSync);
  syncToolbarDock();
}

setCategory(state.category);

renderSources();
if (loadCache()) {
  renderSources();
  renderGiveaways();
  renderSaleStoreChips();
  renderSales();
  renderUpdated();
}
if (location.hash === "#sources-log") {
  sourcesLogReturn = { category: state.category, scrollY: 0, focusId: "menu-btn" };
  sourcesLogHistoryEntry = false;
  history.replaceState({
    view: "sources-log",
    returnCategory: state.category,
    returnScrollY: 0,
  }, "", "#sources-log");
  showSourcesLog({ captureReturn: false });
}
refresh();
setInterval(() => { if (!document.hidden) refresh(); }, 15 * 60000);
setInterval(() => { if (!document.hidden) renderAll(); }, 60000);

/* ---------- install prompt (Android Chrome: add to home screen) ---------- */

let deferredInstallPrompt = null;
window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  deferredInstallPrompt = e;
  $("#install-section").hidden = false;
});
window.addEventListener("appinstalled", () => {
  deferredInstallPrompt = null;
  $("#install-section").hidden = true;
});
$("#install-btn").addEventListener("click", async () => {
  if (!deferredInstallPrompt) return;
  deferredInstallPrompt.prompt();
  await deferredInstallPrompt.userChoice.catch(() => null);
  deferredInstallPrompt = null;
  $("#install-section").hidden = true;
});

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    let swReloaded = false;
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (swReloaded) return; swReloaded = true; location.reload();
    });
    navigator.serviceWorker.register("sw.js").then((reg) => reg.update()).catch(() => {});
  });
}
