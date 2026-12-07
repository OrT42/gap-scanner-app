/* Gap Scanner PWA. Reads the daily scan JSON files from a private GitHub repo. */
"use strict";

const VERSION = "1.1.0";
const DEFAULT_REPO = "OrT42/Gap-Scanner";
const LS = {
  token: "gs.token", repo: "gs.repo", days: "gs.days", day: (d) => `gs.day.${d}`,
  filters: "gs.filters", watch: "gs.watch", lastSeen: "gs.lastSeen",
};
const TREND_HE = { up: "עולה", down: "יורדת", sideways: "דשדוש", unknown: "לא ידוע" };

const state = {
  days: [],            // [{date, sha}] newest first
  current: null,       // date string
  data: null,          // scan JSON for current day
  offline: false,
  loading: false,
  error: null,
  scan: null,          // {phase: "start"|"queued"|"running", since: ms} while a scan-now run is going
  filters: Object.assign(
    { dir: "all", trend: false, news: false, watch: false, sort: "score", q: "" },
    readJSON(LS.filters, {})
  ),
  watch: new Set(readJSON(LS.watch, [])),
};

/* ---------------- helpers ---------------- */
function readJSON(key, fallback) {
  try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : fallback; } catch { return fallback; }
}
function writeJSON(key, val) {
  try { localStorage.setItem(key, JSON.stringify(val)); } catch { /* storage full: ignore */ }
}
const $ = (sel, root = document) => root.querySelector(sel);
function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function safeUrl(u) {
  try { const x = new URL(u); return x.protocol === "https:" || x.protocol === "http:" ? x.href : null; } catch { return null; }
}
const symOk = (s) => /^[A-Z][A-Z0-9.\-]{0,9}$/.test(s || "");
const fmtPrice = (v) => (v == null ? "—" : Number(v).toFixed(2));
const fmtPct = (v, d = 2) => (v == null ? "—" : `${v > 0 ? "+" : ""}${Number(v).toFixed(d)}%`);
function fmtVol(v) {
  if (v == null) return "—";
  v = Number(v);
  if (v >= 1e9) return (v / 1e9).toFixed(1) + "B";
  if (v >= 1e6) return (v / 1e6).toFixed(1) + "M";
  if (v >= 1e3) return Math.round(v / 1e3) + "K";
  return String(Math.round(v));
}
function fmtDay(d) {
  return new Date(d + "T12:00:00Z").toLocaleDateString("he-IL", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
}
function ago(iso) {
  if (!iso) return "";
  const m = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (m < 1) return "עכשיו";
  if (m < 60) return `לפני ${m} דק׳`;
  const h = Math.round(m / 60);
  if (h < 24) return h === 1 ? "לפני שעה" : `לפני ${h} שעות`;
  const d = Math.round(h / 24);
  return d === 1 ? "אתמול" : `לפני ${d} ימים`;
}
function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove("show"), 2800);
}
const settings = () => ({ token: localStorage.getItem(LS.token) || "", repo: localStorage.getItem(LS.repo) || DEFAULT_REPO });

/* ---------------- GitHub API ---------------- */
async function gh(path, raw = false, { method = "GET", body } = {}) {
  const { token, repo } = settings();
  const res = await fetch(`https://api.github.com/repos/${repo}/${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: raw ? "application/vnd.github.raw+json" : "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    cache: "no-store",
  });
  if (!res.ok) {
    const err = new Error(`GitHub ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return res.status === 204 ? null : res.json();
}

/* ---------------- scan now (runs the scanner on GitHub Actions) ---------------- */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function scanNow() {
  if (state.scan) return;
  const t0 = Date.now();
  state.scan = { phase: "start", since: t0 };
  render();
  try {
    await gh("actions/workflows/scan.yml/dispatches", false, { method: "POST", body: { ref: "main" } });
  } catch (e) {
    state.scan = null;
    render();
    if (e.status === 403 || e.status === 404) return showActionsHelp();
    return toast(navigator.onLine ? "לא הצלחתי להפעיל סריקה." : "אין חיבור לאינטרנט.");
  }
  let run = null;
  while (Date.now() - t0 < 8 * 60 * 1000) {
    await sleep(run ? 7000 : 4000);
    try {
      const res = await gh("actions/workflows/scan.yml/runs?event=workflow_dispatch&per_page=5");
      run = (res.workflow_runs || []).find((r) => new Date(r.created_at).getTime() >= t0 - 60000) || run;
    } catch { continue; }
    if (!run) continue;
    if (run.status !== "completed") {
      state.scan = { phase: run.status === "in_progress" ? "running" : "queued", since: t0 };
      render();
      continue;
    }
    state.scan = null;
    if (run.conclusion !== "success") {
      render();
      return toast("הסריקה נכשלה. אפשר לראות את הפרטים ב-GitHub ← Actions.");
    }
    const before = state.days[0]?.date && readJSON(LS.day(state.days[0].date), null)?.data?.generated_at;
    state.current = null;  // jump to the newest day
    await load();
    const fresh = state.data && state.data.generated_at !== before && new Date(state.data.generated_at).getTime() >= t0 - 120000;
    return toast(fresh
      ? `הסריקה עודכנה · ${state.data.rows.length} מניות`
      : "אין סריקה חדשה: השוק סגור היום, או שהטרום-מסחר עוד לא התחיל (מ-11:05 שעון ישראל בחורף).");
  }
  state.scan = null;
  render();
  toast("הסריקה לוקחת יותר מהרגיל. אפשר לרענן בעוד כמה דקות.");
}

function showActionsHelp() {
  openSheet(`
    <header><div class="title"><div class="sym">צריך עוד הרשאה אחת</div></div>
      <button class="icon-btn" data-act="close" aria-label="סגירה"><span>✕</span></button></header>
    <div class="body">
      <div class="panel" style="margin:0">
        <p style="margin-top:0">כדי שהכפתור <b>סרוק עכשיו</b> יוכל להפעיל את הסורק, הטוקן צריך הרשאה ל-Actions. לא צריך טוקן חדש, רק לערוך את הקיים:</p>
        <ol>
          <li>נכנסים ל-<a href="https://github.com/settings/personal-access-tokens" target="_blank" rel="noopener">רשימת הטוקנים ב-GitHub</a> ולוחצים על <code>gap-scanner-app</code>.</li>
          <li>לוחצים <b>Edit</b>.</li>
          <li>תחת <b>Permissions</b> ← <b>Repositories</b> ← <b>+ Add permissions</b> בוחרים <b>Actions</b>, ומשנים אותה ל-<code>Read and write</code>.</li>
          <li>לוחצים <b>Update</b> למטה. הטוקן נשאר אותו טוקן, אין צורך להדביק אותו שוב.</li>
        </ol>
        <small class="muted">ההרשאה הזו מאפשרת רק להפעיל את הסורק ולראות את מצב ההרצות, בריפו Gap-Scanner בלבד.</small>
      </div>
    </div>`);
}

function scanLabel() {
  if (!state.scan) return "⚡ סרוק עכשיו";
  const sec = Math.round((Date.now() - state.scan.since) / 1000);
  const t = sec < 60 ? `${sec} שנ׳` : `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
  return { start: "מפעיל…", queued: `ממתין לתור… ${t}`, running: `סורק… ${t}` }[state.scan.phase];
}

async function fetchDays() {
  const list = await gh("contents/data");
  const days = list
    .filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f.name))
    .map((f) => ({ date: f.name.slice(0, 10), sha: f.sha }))
    .sort((a, b) => (a.date < b.date ? 1 : -1));
  writeJSON(LS.days, days);
  return days;
}

async function fetchDay(day) {
  const cached = readJSON(LS.day(day.date), null);
  if (cached && cached.sha === day.sha) return cached.data;
  const data = await gh(`contents/data/${day.date}.json`, true);
  writeJSON(LS.day(day.date), { sha: day.sha, data });
  pruneCache();
  return data;
}

function pruneCache() {
  const keep = new Set(state.days.slice(0, 30).map((d) => LS.day(d.date)));
  for (let i = localStorage.length - 1; i >= 0; i--) {
    const k = localStorage.key(i);
    if (k && k.startsWith("gs.day.") && !keep.has(k)) localStorage.removeItem(k);
  }
}

function explainError(e) {
  if (e.status === 401) return "הטוקן לא תקין או שפג תוקפו. צריך ליצור טוקן חדש בהגדרות.";
  if (e.status === 403) return "לטוקן אין הרשאה לקרוא את הריפו. בדוק שנתת לו Contents: Read-only על Gap-Scanner.";
  if (e.status === 404) return "הריפו או תיקיית הנתונים לא נמצאו. בדוק את שם הריפו בהגדרות, ושהסריקה כבר רצה לפחות פעם אחת.";
  return "לא הצלחתי להתחבר ל-GitHub.";
}

/* ---------------- loading ---------------- */
async function load({ day = null, quiet = false } = {}) {
  if (!settings().token) return render();
  state.loading = true;
  state.error = null;
  if (!quiet) render();
  const prevLatest = state.days[0]?.date;
  try {
    state.days = await fetchDays();
    state.offline = false;
  } catch (e) {
    state.days = readJSON(LS.days, []);
    if (!state.days.length || e.status) state.error = explainError(e);
    state.offline = !e.status;
  }
  const latest = state.days[0]?.date;
  const followLatest = !state.current || state.current === prevLatest;
  const target = day || (followLatest ? latest : state.current);
  const entry = state.days.find((d) => d.date === target) || state.days[0];
  if (entry) {
    try {
      state.data = await fetchDay(entry);
      state.current = entry.date;
    } catch (e) {
      const cached = readJSON(LS.day(entry.date), null);
      if (cached) { state.data = cached.data; state.current = entry.date; state.offline = true; }
      else state.error = explainError(e);
    }
  }
  if (latest && latest !== localStorage.getItem(LS.lastSeen)) {
    if (localStorage.getItem(LS.lastSeen) && latest === state.current) toast(`סריקה חדשה: ${fmtDay(latest)}`);
    localStorage.setItem(LS.lastSeen, latest);
  }
  state.loading = false;
  render();
}

/* ---------------- scoring helpers (mirror scanner/gaps.py) ---------------- */
function scoreParts(r, cfg) {
  const s = cfg?.score;
  if (!s) return null;
  const trend = ["sideways", "unknown"].includes(r.trend) ? 0.5 : r.trend === r.direction ? 1 : 0;
  return [
    { n: "גודל גאפ", w: s.weight_gap, f: Math.min(Math.abs(r.gap_pct) / s.gap_cap_pct, 1) },
    { n: "נפח יחסי", w: s.weight_rvol, f: Math.min((r.rvol || 0) / s.rvol_cap, 1) },
    { n: "התאמה למגמה", w: s.weight_trend, f: trend },
    { n: "חדשות", w: s.weight_news, f: r.news?.length ? 1 : 0 },
  ];
}

function filteredRows() {
  const f = state.filters;
  let rows = (state.data?.rows || []).slice();
  if (f.dir !== "all") rows = rows.filter((r) => r.direction === f.dir);
  if (f.trend) rows = rows.filter((r) => r.trend === r.direction);
  if (f.news) rows = rows.filter((r) => r.news?.length);
  if (f.watch) rows = rows.filter((r) => state.watch.has(r.symbol));
  if (f.q) {
    const q = f.q.trim().toUpperCase();
    rows = rows.filter((r) => r.symbol.includes(q) || (r.name || "").toUpperCase().includes(q));
  }
  const key = {
    score: (r) => r.score, gap: (r) => Math.abs(r.gap_pct), rvol: (r) => r.rvol || 0,
    vol: (r) => r.pm_volume, sym: null,
  }[f.sort];
  if (key) rows.sort((a, b) => key(b) - key(a));
  else rows.sort((a, b) => a.symbol.localeCompare(b.symbol));
  return rows;
}

/* ---------------- views ---------------- */
function render() {
  const app = $("#app");
  if (!settings().token) { app.innerHTML = setupView(); bindSetup(app); return; }
  app.innerHTML = topBar() + `<main>${mainView()}</main>`;
  bindMain(app);
}

function topBar() {
  return `
  <header class="top">
    <div class="brand"><img src="icons/icon-192.png" alt=""><span>סורק גאפים</span></div>
    <div class="spacer"></div>
    <button class="scan-btn ${state.scan ? "busy" : ""}" data-act="scan" ${state.scan ? "disabled" : ""}>${scanLabel()}</button>
    <button class="icon-btn ${state.loading ? "spin" : ""}" data-act="refresh" aria-label="רענון"><span>⟳</span></button>
    <button class="icon-btn" data-act="settings" aria-label="הגדרות"><span>⚙</span></button>
  </header>`;
}

function mainView() {
  if (state.error && !state.data) {
    return `<div class="notice err"><b>שגיאה:</b> ${esc(state.error)}
      <div class="row" style="margin-top:12px"><button class="btn primary" data-act="settings">להגדרות</button>
      <button class="btn" data-act="refresh">נסה שוב</button></div></div>`;
  }
  if (!state.data) {
    return `<div class="empty">${state.loading ? "טוען סריקות…" : "עדיין אין סריקות. הסריקה הראשונה תופיע אחרי שהסורק ירוץ."}</div>`;
  }
  const d = state.data;
  const rows = d.rows || [];
  const view = filteredRows();
  const ups = rows.filter((r) => r.direction === "up").length;
  const withTrend = rows.filter((r) => r.trend === r.direction).length;
  const idx = state.days.findIndex((x) => x.date === state.current);
  const isLatest = idx === 0;
  const f = state.filters;
  const watchedHere = rows.filter((r) => state.watch.has(r.symbol)).length;

  return `
  ${state.offline ? `<div class="banner">אין חיבור לאינטרנט. מוצגים נתונים שמורים.</div>` : ""}
  ${state.error && state.data ? `<div class="banner">${esc(state.error)}</div>` : ""}
  <section class="daybar">
    <div class="daypick">
      <button class="icon-btn" data-act="older" ${idx >= state.days.length - 1 ? "disabled" : ""} aria-label="יום קודם"><span>›</span></button>
      <select data-act="day" aria-label="בחירת יום">
        ${state.days.map((x) => `<option value="${x.date}" ${x.date === state.current ? "selected" : ""}>${esc(fmtDay(x.date))}</option>`).join("")}
      </select>
      <button class="icon-btn" data-act="newer" ${idx <= 0 ? "disabled" : ""} aria-label="יום הבא"><span>‹</span></button>
    </div>
    <div class="daymeta">
      ${d.mode === "intraday" ? "במהלך המסחר · גאפ ממחיר הפתיחה" : "טרום-מסחר"} · נתונים עד <span class="ltr num">${esc(d.cutoff)}</span> שעון ניו יורק · עודכן ${esc(ago(d.generated_at))}
    </div>
    ${isLatest ? `<span class="badge live">● הסריקה האחרונה</span>` : ""}
    ${d.replay ? `<span class="badge warn">הרצה חוזרת על יום עבר</span>` : ""}
  </section>

  <section class="stats">
    <div class="stat"><div class="v num">${rows.length}</div><div class="l">עומדות בתנאים</div></div>
    <div class="stat"><div class="v num up">${ups}</div><div class="l">גאפ למעלה ▲</div></div>
    <div class="stat"><div class="v num down">${rows.length - ups}</div><div class="l">גאפ למטה ▼</div></div>
    <div class="stat hide-sm"><div class="v num">${withTrend}</div><div class="l">בכיוון המגמה</div></div>
    <div class="stat hide-sm"><div class="v num">${esc(fmtVol(d.stats?.scanned))}</div><div class="l">מניות נסרקו</div></div>
  </section>

  <section class="filters">
    <div class="seg" role="group" aria-label="כיוון">
      ${[["all", "הכל"], ["up", "▲ למעלה"], ["down", "▼ למטה"]]
        .map(([v, l]) => `<button data-dir="${v}" class="${f.dir === v ? "on" : ""}">${l}</button>`).join("")}
    </div>
    <button class="toggle ${f.trend ? "on" : ""}" data-tog="trend">✓ עם המגמה</button>
    <button class="toggle ${f.news ? "on" : ""}" data-tog="news">📰 עם חדשות</button>
    <button class="toggle ${f.watch ? "on" : ""}" data-tog="watch">★ במעקב${watchedHere ? ` (${watchedHere})` : ""}</button>
    <span class="grow"></span>
    <input type="search" placeholder="חיפוש מניה" value="${esc(f.q)}" data-act="search" aria-label="חיפוש">
    <select data-act="sort" aria-label="מיון">
      ${[["score", "מיון: ציון"], ["gap", "מיון: גודל גאפ"], ["rvol", "מיון: נפח יחסי"], ["vol", "מיון: נפח טרום"], ["sym", "מיון: א-ב"]]
        .map(([v, l]) => `<option value="${v}" ${f.sort === v ? "selected" : ""}>${l}</option>`).join("")}
    </select>
  </section>

  ${view.length
    ? `<section class="grid">${view.map(card).join("")}</section>`
    : `<div class="empty">${rows.length ? "אין מניות שמתאימות לסינון שבחרת." : "אף מניה לא עמדה בכל התנאים בבוקר הזה."}</div>`}

  <p class="foot">כלי סינון בלבד ואינו ייעוץ השקעות · נתונים: Alpaca (SIP, בעיכוב של 15 דקות) · גרסה ${VERSION}</p>`;
}

function gapBar(r) {
  const lows = [r.pm_low, r.day_low, r.price].filter((v) => v != null);
  const highs = [r.pm_high, r.day_high, r.price].filter((v) => v != null);
  const rl = Math.min(...lows), rh = Math.max(...highs);
  const lo = Math.min(rl, r.prev_close), hi = Math.max(rh, r.prev_close);
  const span = hi - lo || 1;
  const pos = (v) => ((v - lo) / span) * 100;
  const a = pos(r.prev_close), b = pos(r.price);
  const pl = pos(rl), ph = pos(rh);
  return `
  <div class="gapbar" aria-hidden="true">
    <div class="track"></div>
    <div class="zone ${r.direction}" style="left:${Math.min(a, b)}%;width:${Math.abs(b - a)}%"></div>
    <div class="range" style="left:${pl}%;width:${Math.max(ph - pl, 1)}%"></div>
    <div class="tick" style="left:${a}%"></div>
    <div class="dot ${r.direction}" style="left:${b}%"></div>
    <div class="lbl" style="left:${Math.min(Math.max(a, 8), 92)}%">סגירה ${fmtPrice(r.prev_close)}</div>
  </div>`;
}

function intradayChips(r) {
  const holding = (r.direction === "up") === (r.change_from_open_pct >= 0);
  return `<span class="chip ${holding ? "good" : "bad"}">מהפתיחה <b class="ltr num">${fmtPct(r.change_from_open_pct, 1)}</b></span>
    <span class="chip ${r.gap_fill_pct >= 100 ? "bad" : ""}">${r.gap_fill_pct >= 100 ? "הגאפ נסגר" : `סגירת גאפ <b class="ltr num">${Math.round(r.gap_fill_pct)}%</b>`}</span>`;
}

function card(r) {
  const withTrend = r.trend === r.direction;
  const against = ["up", "down"].includes(r.trend) && !withTrend;
  const watched = state.watch.has(r.symbol);
  const score = Math.round(r.score);
  const ringColor = score >= 75 ? "var(--up)" : score >= 50 ? "var(--accent)" : "var(--faint)";
  const headline = r.news?.[0]?.headline;
  return `
  <article class="card ${watched ? "watched" : ""}" data-sym="${esc(r.symbol)}" tabindex="0">
    <div class="head">
      <div class="ring" style="--p:${score};--c:${ringColor}"><span class="num">${score}</span></div>
      <div class="who">
        <div class="sym ltr">${esc(r.symbol)}</div>
        <div class="name" dir="auto">${esc(r.name || "")}</div>
      </div>
      <button class="star ${watched ? "on" : ""}" data-star="${esc(r.symbol)}" aria-label="מעקב">${watched ? "★" : "☆"}</button>
    </div>
    <div class="mid">
      <span class="gap-pill ${r.direction} ltr num">${r.direction === "up" ? "▲" : "▼"} ${fmtPct(r.gap_pct)}</span>
      <span class="px">${r.mode === "intraday"
        ? `עכשיו <b class="ltr num">${fmtPrice(r.price)}</b> · פתיחה <span class="ltr num">${fmtPrice(r.open)}</span>`
        : `טרום <b class="ltr num">${fmtPrice(r.price)}</b>`} · סגירה <span class="ltr num">${fmtPrice(r.prev_close)}</span></span>
    </div>
    ${gapBar(r)}
    <div class="chips">
      <span class="chip">נפח יחסי <b class="ltr num">${r.rvol ? r.rvol.toFixed(1) + "x" : "—"}</b></span>
      <span class="chip">${r.mode === "intraday" ? "נפח" : "נפח טרום"} <b class="ltr num">${fmtVol(r.volume ?? r.pm_volume)}</b></span>
      ${r.mode === "intraday" ? intradayChips(r) : ""}
      <span class="chip ${withTrend ? "good" : against ? "bad" : ""}">מגמה ${TREND_HE[r.trend] || "—"}${withTrend ? " ✓" : ""}</span>
      ${r.spread_pct != null ? `<span class="chip">ספרד <b class="ltr num">${r.spread_pct.toFixed(2)}%</b></span>` : ""}
    </div>
    ${headline ? `<div class="headline">📰 <span dir="auto">${esc(headline)}</span></div>` : ""}
  </article>`;
}

/* ---------------- detail sheet ---------------- */
function openDetail(sym) {
  const r = state.data?.rows?.find((x) => x.symbol === sym);
  if (!r || !symOk(r.symbol)) return;
  const cfg = state.data.config;
  const parts = scoreParts(r, cfg);
  const watched = state.watch.has(r.symbol);
  const levels = [
    { n: "גבוה טרום-מסחר", v: r.pm_high },
    { n: r.mode === "intraday" ? "מחיר עכשיו" : "מחיר טרום-מסחר", v: r.price, cur: true },
    { n: "פתיחה", v: r.open },
    { n: "גבוה יומי", v: r.day_high },
    { n: "נמוך יומי", v: r.day_low },
    { n: "נמוך טרום-מסחר", v: r.pm_low },
    { n: "סגירה קודמת", v: r.prev_close },
    { n: `ממוצע נע ${cfg?.trend?.sma_short ?? 20}`, v: r.sma_short },
    { n: `ממוצע נע ${cfg?.trend?.sma_long ?? 50}`, v: r.sma_long },
  ].filter((l) => l.v != null).sort((a, b) => b.v - a.v);
  const tv = `https://s.tradingview.com/widgetembed/?symbol=${encodeURIComponent(r.symbol)}&interval=5&theme=${
    matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark"
  }&style=1&locale=he_IL&timezone=America%2FNew_York&hide_side_toolbar=1&allow_symbol_change=0&withdateranges=1&saveimage=0`;
  const news = (r.news || []).map((n) => {
    const u = safeUrl(n.url);
    return u ? `<a href="${esc(u)}" target="_blank" rel="noopener noreferrer" dir="auto">${esc(n.headline)}${n.source ? `<small>${esc(n.source)}</small>` : ""}</a>`
             : `<a>${esc(n.headline)}</a>`;
  }).join("");

  openSheet(`
    <header>
      <div class="title"><div class="sym ltr">${esc(r.symbol)}</div><div class="name" dir="auto">${esc(r.name || "")}</div></div>
      <span class="gap-pill ${r.direction} ltr num">${r.direction === "up" ? "▲" : "▼"} ${fmtPct(r.gap_pct)}</span>
      <button class="star ${watched ? "on" : ""}" data-star="${esc(r.symbol)}" aria-label="מעקב">${watched ? "★" : "☆"}</button>
      <button class="icon-btn" data-act="close" aria-label="סגירה"><span>✕</span></button>
    </header>
    <div class="body">
      <div class="chart"><iframe src="${tv}" title="גרף ${esc(r.symbol)}" loading="lazy" allowfullscreen></iframe></div>

      <div class="kv">
        <div><div class="l">${r.mode === "intraday" ? "מחיר" : "מחיר טרום"} (${esc(r.pm_last_time || "")})</div><div class="v ltr num">${fmtPrice(r.price)}</div></div>
        ${r.mode === "intraday" ? `
        <div><div class="l">פתיחה</div><div class="v ltr num">${fmtPrice(r.open)}</div></div>
        <div><div class="l">שינוי מהפתיחה</div><div class="v ltr num ${r.change_from_open_pct >= 0 ? "up" : "down"}">${fmtPct(r.change_from_open_pct)}</div></div>
        <div><div class="l">סגירת הגאפ</div><div class="v ltr num">${Math.round(r.gap_fill_pct)}%</div></div>
        <div><div class="l">נפח מ-04:00</div><div class="v ltr num">${fmtVol(r.volume)}</div></div>
        <div><div class="l">טווח יומי</div><div class="v ltr num">${fmtPrice(r.day_low)}–${fmtPrice(r.day_high)}</div></div>` : ""}
        <div><div class="l">סגירה קודמת</div><div class="v ltr num">${fmtPrice(r.prev_close)}</div></div>
        <div><div class="l">פער בדולרים</div><div class="v ltr num ${r.direction}">${fmtPrice((r.mode === "intraday" ? r.open : r.price) - r.prev_close)}</div></div>
        <div><div class="l">נפח טרום-מסחר</div><div class="v ltr num">${fmtVol(r.pm_volume)}</div></div>
        <div><div class="l">נפח יחסי</div><div class="v ltr num">${r.rvol ? r.rvol.toFixed(1) + "x" : "—"}</div></div>
        <div><div class="l">נפח יומי ממוצע</div><div class="v ltr num">${fmtVol(r.avg_volume)}</div></div>
        <div><div class="l">טווח טרום-מסחר</div><div class="v ltr num">${fmtPrice(r.pm_low)}–${fmtPrice(r.pm_high)}</div></div>
        <div><div class="l">מגמה</div><div class="v ${r.trend === r.direction ? "up" : ""}">${TREND_HE[r.trend] || "—"}${r.trend === r.direction ? " ✓" : ""}</div></div>
        <div><div class="l">ספרד (IEX)</div><div class="v ltr num">${r.spread_pct != null ? r.spread_pct.toFixed(2) + "%" : "—"}</div></div>
      </div>

      <div>
        <h3>רמות מפתח</h3>
        <div class="levels">${levels.map((l) => `
          <div class="lv ${l.cur ? "cur" : ""}"><span class="n">${esc(l.n)}</span>
            <span class="ltr num">${fmtPrice(l.v)}</span>
            <span class="ltr num muted" style="min-width:64px;text-align:left">${l.cur ? "" : fmtPct(((l.v - r.price) / r.price) * 100, 1)}</span>
          </div>`).join("")}
        </div>
      </div>

      ${parts ? `<div>
        <h3>פירוק הציון · <span class="ltr num">${Math.round(r.score)}/100</span></h3>
        <div class="scorebar">${parts.map((p) => `
          <div class="r"><span>${p.n}</span><div class="bar"><i style="width:${p.f * 100}%"></i></div>
          <span class="ltr num muted">${Math.round(p.w * p.f)}/${p.w}</span></div>`).join("")}
        </div></div>` : ""}

      <div class="news"><h3>חדשות (24 שעות)</h3>${news || `<div class="empty">לא נמצאו חדשות.</div>`}</div>

      <div>
        <h3>פתיחה באתרים</h3>
        <div class="links">
          <a class="btn" target="_blank" rel="noopener" href="https://www.tradingview.com/chart/?symbol=${encodeURIComponent(r.symbol)}">TradingView</a>
          <a class="btn" target="_blank" rel="noopener" href="https://finviz.com/quote.ashx?t=${encodeURIComponent(r.symbol)}">Finviz</a>
          <a class="btn" target="_blank" rel="noopener" href="https://finance.yahoo.com/quote/${encodeURIComponent(r.symbol)}">Yahoo Finance</a>
          <a class="btn" target="_blank" rel="noopener" href="https://stocktwits.com/symbol/${encodeURIComponent(r.symbol)}">StockTwits</a>
        </div>
      </div>
      <p class="foot">כלי סינון בלבד ואינו ייעוץ השקעות.</p>
    </div>`);
}

function openSheet(html) {
  const root = $("#sheet-root");
  root.innerHTML = `<div class="scrim" data-act="close"></div><aside class="sheet" role="dialog" aria-modal="true">${html}</aside>`;
  document.body.style.overflow = "hidden";
  if (location.hash !== "#sheet") history.pushState({ sheet: true }, "", "#sheet");
  root.onclick = (e) => {
    const star = e.target.closest("[data-star]");
    if (star) return toggleWatch(star.dataset.star, star);
    if (e.target.closest("[data-act=close]")) closeSheet();
  };
}
function closeSheet(fromPop = false) {
  const root = $("#sheet-root");
  if (!root.innerHTML) return;
  root.innerHTML = "";
  document.body.style.overflow = "";
  if (!fromPop && location.hash === "#sheet") history.back();
}
window.addEventListener("popstate", () => closeSheet(true));
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeSheet(); });

function toggleWatch(sym, btn) {
  if (state.watch.has(sym)) state.watch.delete(sym); else state.watch.add(sym);
  writeJSON(LS.watch, [...state.watch]);
  const on = state.watch.has(sym);
  if (btn) { btn.classList.toggle("on", on); btn.textContent = on ? "★" : "☆"; }
  toast(on ? `${sym} נוספה למעקב` : `${sym} הוסרה מהמעקב`);
  render();
}

/* ---------------- settings / setup ---------------- */
function tokenHelp() {
  const repo = esc(settings().repo);
  return `
  <ol>
    <li>במחשב או בדפדפן, נכנסים ל-<a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener">יצירת טוקן ב-GitHub</a>.</li>
    <li><b>Token name:</b> <code>gap-scanner-app</code> · <b>Expiration:</b> שנה.</li>
    <li><b>Repository access:</b> <code>Only select repositories</code> ← <code>${repo.split("/")[1] || repo}</code>.</li>
    <li><b>Permissions</b> ← <b>Repositories</b> ← <b>+ Add permissions</b>: <b>Contents</b> <code>Read-only</code>, ו-<b>Actions</b> <code>Read and write</code> (בשביל הכפתור סרוק עכשיו). שום הרשאה אחרת.</li>
    <li><b>Generate token</b>, מעתיקים את הטוקן (מתחיל ב-<code>github_pat_</code>) ומדביקים כאן.</li>
  </ol>
  <small class="muted">הטוקן נשמר רק במכשיר הזה, ויכול רק לקרוא את הריפו של התוצאות.</small>`;
}

function settingsForm(first) {
  const { token, repo } = settings();
  return `
  <div class="field">
    <label for="f-token">טוקן GitHub (קריאה בלבד)</label>
    <input id="f-token" type="password" autocomplete="off" spellcheck="false" placeholder="github_pat_…" value="${esc(token)}">
  </div>
  <div class="field">
    <label for="f-repo">ריפו התוצאות</label>
    <input id="f-repo" type="text" autocomplete="off" spellcheck="false" value="${esc(repo)}">
    <small>ברירת מחדל: <code>${DEFAULT_REPO}</code></small>
  </div>
  <div class="row">
    <button class="btn primary" data-act="save">${first ? "התחברות" : "שמירה"}</button>
    ${first ? "" : `<button class="btn" data-act="showtoken">הצגת הטוקן</button>
    <button class="btn danger" data-act="clear">ניקוי נתונים שמורים</button>`}
  </div>
  <p class="muted" data-out style="min-height:1.4em"></p>`;
}

async function saveSettings(root, first) {
  const token = $("#f-token", root).value.trim();
  const repo = $("#f-repo", root).value.trim() || DEFAULT_REPO;
  const out = $("[data-out]", root);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) { out.textContent = "שם הריפו צריך להיות בצורה owner/repo."; return; }
  if (!token) { out.textContent = "צריך להדביק טוקן."; return; }
  const oldRepo = settings().repo;
  localStorage.setItem(LS.token, token);
  localStorage.setItem(LS.repo, repo);
  out.textContent = "בודק חיבור…";
  try {
    await gh("contents/data");
    if (repo !== oldRepo) { clearCache(); state.current = null; }
    toast("מחובר ✓");
    if (!first) closeSheet();
    load();
  } catch (e) {
    out.textContent = explainError(e);
    if (first) { localStorage.removeItem(LS.token); }
  }
}

function clearCache() {
  for (let i = localStorage.length - 1; i >= 0; i--) {
    const k = localStorage.key(i);
    if (k && (k.startsWith("gs.day.") || k === LS.days)) localStorage.removeItem(k);
  }
}

function setupView() {
  return `
  <div class="setup">
    <h1><img src="icons/icon-192.png" alt="">סורק גאפים</h1>
    <p class="muted">מניות אמריקאיות שפותחות בגאפ, כל בוקר לפני הפתיחה. התוצאות נמצאות בריפו פרטי ב-GitHub, ולכן צריך פעם אחת טוקן לקריאה בלבד.</p>
    <div class="panel"><b>יצירת טוקן</b>${tokenHelp()}</div>
    <div class="panel">${settingsForm(true)}</div>
  </div>`;
}
function bindSetup(root) {
  root.onclick = (e) => { if (e.target.closest("[data-act=save]")) saveSettings(root, true); };
}

function openSettings() {
  openSheet(`
    <header><div class="title"><div class="sym">הגדרות</div></div>
      <button class="icon-btn" data-act="close" aria-label="סגירה"><span>✕</span></button></header>
    <div class="body">
      <div class="panel" style="margin:0">${settingsForm(false)}</div>
      <div class="panel" style="margin:0"><b>איך יוצרים טוקן חדש</b>${tokenHelp()}</div>
      <div class="panel" style="margin:0">
        <b>התקנה במסך הבית</b>
        <p class="muted" style="margin:6px 0 0">ב-Chrome: תפריט ⋮ ← <b>התקנת אפליקציה</b> או <b>הוספה למסך הבית</b>.</p>
      </div>
      <p class="foot">גרסה ${VERSION} · כלי סינון בלבד ואינו ייעוץ השקעות.</p>
    </div>`);
  const root = $("#sheet-root");
  const prev = root.onclick;
  root.onclick = (e) => {
    if (e.target.closest("[data-act=save]")) return saveSettings(root, false);
    if (e.target.closest("[data-act=showtoken]")) { const i = $("#f-token", root); i.type = i.type === "password" ? "text" : "password"; return; }
    if (e.target.closest("[data-act=clear]")) { clearCache(); toast("הנתונים השמורים נוקו"); closeSheet(); load(); return; }
    prev(e);
  };
}

/* ---------------- main bindings ---------------- */
function setFilter(patch) {
  Object.assign(state.filters, patch);
  writeJSON(LS.filters, state.filters);
  render();
}

function bindMain(root) {
  root.onclick = (e) => {
    const t = e.target;
    const star = t.closest("[data-star]");
    if (star) { e.stopPropagation(); return toggleWatch(star.dataset.star); }
    const act = t.closest("[data-act]")?.dataset.act;
    if (act === "refresh") return load({ quiet: false });
    if (act === "settings") return openSettings();
    if (act === "scan") return scanNow();
    if (act === "older" || act === "newer") {
      const i = state.days.findIndex((x) => x.date === state.current) + (act === "older" ? 1 : -1);
      if (state.days[i]) load({ day: state.days[i].date });
      return;
    }
    const dir = t.closest("[data-dir]")?.dataset.dir;
    if (dir) return setFilter({ dir });
    const tog = t.closest("[data-tog]")?.dataset.tog;
    if (tog) return setFilter({ [tog]: !state.filters[tog] });
    const c = t.closest(".card");
    if (c) openDetail(c.dataset.sym);
  };
  root.onkeydown = (e) => {
    const c = e.target.closest?.(".card");
    if (c && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); openDetail(c.dataset.sym); }
  };
  root.onchange = (e) => {
    const act = e.target.dataset.act;
    if (act === "day") load({ day: e.target.value });
    if (act === "sort") setFilter({ sort: e.target.value });
  };
  const search = $("[data-act=search]", root);
  if (search) {
    search.oninput = () => {
      state.filters.q = search.value;
      writeJSON(LS.filters, state.filters);
      const grid = $(".grid, .empty", root);
      const view = filteredRows();
      const html = view.length ? `<section class="grid">${view.map(card).join("")}</section>`
                               : `<div class="empty">אין מניות שמתאימות לסינון שבחרת.</div>`;
      if (grid) grid.outerHTML = html;
    };
  }
}

/* ---------------- start ---------------- */
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && settings().token && !state.loading) load({ quiet: true });
});
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => navigator.serviceWorker.register("sw.js").catch(() => {}));
}
if (history.state?.sheet) history.replaceState(null, "", location.pathname);

// Show cached data instantly, then refresh from GitHub.
(() => {
  state.days = readJSON(LS.days, []);
  const first = state.days[0];
  const cached = first && readJSON(LS.day(first.date), null);
  if (cached) { state.data = cached.data; state.current = first.date; }
  render();
  load({ quiet: true });
})();
