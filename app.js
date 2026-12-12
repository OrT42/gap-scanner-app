/* Gap Scanner PWA. Reads the daily scan JSON files from a private GitHub repo. */
"use strict";

const VERSION = "1.8.2";
const DEFAULT_REPO = "OrT42/Gap-Scanner";
const LS = {
  token: "gs.token", repo: "gs.repo", days: "gs.days", day: (d) => `gs.day.${d}`,
  filters: "gs.filters", watch: "gs.watch", lastSeen: "gs.lastSeen",
  alpacaKey: "gs.alpacaKey", alpacaSecret: "gs.alpacaSecret", liveOff: "gs.liveOff", live: (d) => `gs.live.${d}`,
  journal: "gs.journal",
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
    { dir: "all", trend: false, market: false, preferred: false, news: false, watch: false, sort: "score", q: "" },
    readJSON(LS.filters, {})
  ),
  watch: new Set(readJSON(LS.watch, [])),
  // Live mode (IEX in real time): the WebSocket feed and the tracking computed from it.
  live: { feed: null, view: null, dirty: false, prev: null, mode: "", computedAt: 0, savedAt: 0 },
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
function toast(msg, ms = 2800) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove("show"), ms);
}
const settings = () => ({ token: localStorage.getItem(LS.token) || "", repo: localStorage.getItem(LS.repo) || DEFAULT_REPO });

/* ---------------- market clock (New York) ---------------- */
function nyNow() {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23", weekday: "short",
  }).formatToParts(new Date()).map((p) => [p.type, p.value]));
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    min: Number(parts.hour) * 60 + Number(parts.minute),
    weekend: parts.weekday === "Sat" || parts.weekday === "Sun",
  };
}
const OPEN_MIN = 9 * 60 + 30, CLOSE_MIN = 16 * 60;

/* ---------------- tracking (the locked list during the session) ---------------- */
// The day's tracking: live (IEX, real time) while it runs for this day, else the scanner's (15 minutes late).
function trk(d = state.data) {
  const v = state.live.view;
  if (v && d && v.date === d.date && Object.keys(v.quotes).length && d.tracking?.session !== "closed") return v;
  return d?.tracking || null;
}
const isLive = () => !!trk()?.live;
const tq = (r) => trk()?.quotes?.[r.symbol] || null;
const withGap = (r, q) => (r.direction === "up" ? q.change_from_open_pct : -q.change_from_open_pct);
const STATUS = {
  holding: { t: "ממשיכה בכיוון הגאפ", c: "good", i: "✅" },
  fading: { t: "חוזרת נגד הגאפ", c: "bad", i: "↩" },
  filled: { t: "הגאפ נסגר", c: "bad", i: "⛔" },
};
// Barak's entry after a counter move: candles against the gap first, then the first candle back with it.
const SETUP = {
  waiting: { t: "ממתינה לנר נגדי והיפוך", c: "", i: "⏳" },
  signal: { t: "סטאפ אחרי תנועה נגדית", c: "good", i: "🎯" },
  target: { t: "הגיעה ליעד 1:1", c: "good", i: "🏁" },
  stopped: { t: "יצאה בסטופ", c: "bad", i: "🛑" },
  straight: { t: "רצה ישר, בלי כניסה", c: "", i: "🚫" },
  none: { t: "בלי היפוך בזמן", c: "", i: "–" },
};
// Gap & Go at the open (video 8): the first 1-minute candle with the gap, entry at its close.
const GO = {
  waiting: { t: "ממתינה לנר הראשון", c: "", i: "⏳" },
  signal: { t: "סטאפ גאפ אנד גו", c: "good", i: "🚀" },
  target: { t: "גאפ אנד גו: יעד 1:1", c: "good", i: "🏁" },
  stopped: { t: "גאפ אנד גו: סטופ", c: "bad", i: "🛑" },
  none: { t: "הנר הראשון נגד הגאפ", c: "", i: "–" },
};
// What each setup earned in the backtest (Jul 2025 – Dec 2026, docs/backtest-results.md in the scanner repo).
// Costs (commission + slippage) take about 0.1R a trade off the counter-move setup, less off Gap & Go.
const HIST = {
  setup: "בבדיקה היסטורית (5,010 עסקאות): 51% הצלחה, ממוצע ‎−0.05R‎, ואחרי עמלות כ-‎−0.15R‎. לא הרוויח לבד.",
  go: "בבדיקה היסטורית (2,899 עסקאות): 55% הצלחה, ממוצע ‎+0.02R‎, אחרי עמלות בערך 0.",
  goNews: "בבדיקה היסטורית, עם דוח בחדשות (375 עסקאות): 60% הצלחה, ממוצע ‎+0.14R‎.",
  goStrong: "בבדיקה היסטורית, פער 10%+ עם דוח (137 עסקאות): 60% הצלחה, ממוצע ‎+0.20R‎. הקבוצה הטובה ביותר, אבל מדגם קטן.",
};
const goHist = (r, go) => (go?.strong ? HIST.goStrong : r.earnings ? HIST.goNews : HIST.go);
const MKT_DIR = { up: ["עולה", "up"], down: ["יורד", "down"], flat: ["שטוח", ""], unknown: ["לא ידוע", ""] };

function setupChip(r, q) {
  return suChip(q?.go, GO, q?.go?.strong ? " 💪" : "") + suChip(q?.setup, SETUP, "");
}
function suChip(su, MAP, tag) {
  if (!su || !MAP[su.state] || (MAP === GO && su.state === "none")) return "";
  const x = MAP[su.state];
  const detail = su.entry != null
    ? ` <b class="ltr num">${esc(su.time)} @ ${fmtPrice(su.entry)}</b>${su.result_pct != null ? ` <span class="ltr num ${su.result_pct >= 0 ? "up" : "down"}">${fmtPct(su.result_pct)}</span>` : ""}`
    : "";
  const spike = su.spike_at && su.state !== "stopped"
    ? `<span class="chip" title="ברק: קפיצה מהירה לסטופ היא ניעור, לא יוצאים. יוצאים רק כשהמחיר מגיע לסטופ לאט">⚡ ספייק לסטופ (ניעור)</span>` : "";
  return `<span class="chip ${x.c}">${x.i} ${x.t}${tag}${detail}</span>${spike}${spyChip(su)}`;
}

// SPY's 5-minute candle at the entry minute. Barak: no long while SPY is red (or short while green).
const SPY_CANDLE = { green: ["🟢", "ירוק"], red: ["🔴", "אדום"], flat: ["⚪", "שטוח"] };
function spyChip(su) {
  const m = su?.market;
  if (!m || !SPY_CANDLE[m.candle]) return "";
  const [dot, word] = SPY_CANDLE[m.candle];
  const cls = m.aligned === true ? "good" : m.aligned === false ? "bad" : "";
  const title = m.aligned === false ? "ברק: לא נכנסים נגד הנר של SPY" : "נר 5 הדקות של SPY ברגע הכניסה";
  return `<span class="chip ${cls}" title="${title}">${m.aligned === false ? "⚠ " : ""}SPY ${dot} ${word} בכניסה</span>`;
}

// Barak's rules that the scan marks on each stock.
const WARN = {
  foreign: ["⚠ נסחרת גם בחו״ל", "ברק: הגאפ נוצר מהמסחר בבורסה אחרת, לא מוואקום. לא סוחרים בו"],
  beloved: ["⚠ חברה אהובה", "ברק: לא שורט בגאפ דאון על חברות מוכרות, קונים אותן בירידות"],
  crashed: ["⚠ התרסקה אתמול", "ברק: לא לונג אחרי התרסקות, מוסדיים לא ייגעו בה"],
};

function ruleChips(r) {
  const out = [];
  if (r.preferred) out.push(`<span class="chip good" title="ברק: כשהכול מתחבר, זו עסקה ששווה כמות גדולה מהרגיל">⭐ עסקה מועדפת</span>`);
  for (const w of r.warnings || []) if (WARN[w]) out.push(`<span class="chip bad" title="${WARN[w][1]}">${WARN[w][0]}</span>`);
  if (r.second_gap) out.push(`<span class="chip bad" title="גם אתמול היה גאפ באותו כיוון: מתוחה מדי, סיכויים נמוכים יותר">⚠ גאפ שני ברציפות</span>`);
  if (r.market_align === 0 && r.big_gap) out.push(`<span class="chip" title="ברק: גאפ גדול ממשיך בלי קשר לשוק">גאפ גדול, פחות תלוי בשוק</span>`);
  else if (r.market_align === 0) out.push(`<span class="chip bad" title="ברק: לא נגד השוק">⚠ נגד השוק</span>`);
  else if (r.market_align === 1) out.push(`<span class="chip good">✓ עם השוק</span>`);
  if (r.near_extreme) out.push(`<span class="chip bad" title="בבדיקה ההיסטורית זה היה חלש יותר בכל תקופה, ולכן מוריד מהציון">${r.direction === "up" ? "🏔 ליד שיא שנתי" : "🕳 ליד שפל שנתי"} · חלש היסטורית</span>`);
  if (r.earnings) {
    const big = Math.abs(r.gap_pct) >= (state.data?.config?.tracking?.go_strong_gap_pct ?? 10);
    out.push(`<span class="chip ${big ? "good" : ""}" title="${big ? HIST.goStrong : HIST.goNews}">📊 דוח כספי${big ? " · פער גדול 💪" : ""}</span>`);
  }
  return out.join("");
}

function marketBar(d) {
  const m = d.market;
  if (!m || m.gap_pct == null) return "";
  const [t, c] = MKT_DIR[m.direction] || MKT_DIR.unknown;
  const mq = trk(d)?.market;
  const pre = !mq && livePre(m.symbol);
  const candle = mq ? { green: ["🟩", "נר ירוק"], red: ["🟥", "נר אדום"], flat: ["⬜", "נר שטוח"] }[mq.candle] : null;
  return `<section class="market">
    <span class="mk-sym ltr">${esc(m.symbol)}</span>
    <span>טרום-מסחר: <b class="${c}">${t}</b> <span class="ltr num ${c}">${fmtPct(m.gap_pct)}</span></span>
    ${pre && m.prev_close ? `<span class="live-px">לייב <b class="ltr num">${fmtPrice(pre.price)}</b> <span class="ltr num ${pre.price >= m.prev_close ? "up" : "down"}">${fmtPct(((pre.price - m.prev_close) / m.prev_close) * 100)}</span></span>` : ""}
    ${mq ? `<span>מהפתיחה <span class="ltr num ${mq.change_from_open_pct >= 0 ? "up" : "down"}">${fmtPct(mq.change_from_open_pct)}</span></span>
      <span>${candle[0]} ${candle[1]} (5 דק׳, <span class="ltr num">${esc(mq.candle_time)}</span>)</span>
      ${mq.at_high ? `<span class="up">בשיא היום</span>` : ""}` : ""}
    <span class="muted small grow-text">ברק: לונג כשהשוק עולה, שורט כשהוא יורד</span>
  </section>`;
}

function sparkline(r, q, h = 56) {
  const pts = q.series || [];
  if (pts.length < 2) return "";
  const W = 300, slot = (t) => { const [hh, mm] = t.split(":").map(Number); return (hh * 60 + mm - OPEN_MIN) / 5; };
  const vals = pts.map((p) => p[1]).concat([r.prev_close, q.open]);
  let lo = Math.min(...vals), hi = Math.max(...vals);
  const pad = (hi - lo) * 0.08 || 0.01; lo -= pad; hi += pad;
  const x = (t) => (Math.min(Math.max(slot(t), 0), 77) / 77) * W;
  const y = (v) => h - ((v - lo) / (hi - lo)) * h;
  const line = pts.map((p) => `${x(p[0]).toFixed(1)},${y(p[1]).toFixed(1)}`).join(" ");
  const last = pts[pts.length - 1];
  const up = q.price >= q.open;
  const color = up ? "var(--up)" : "var(--down)";
  const area = `${x(pts[0][0]).toFixed(1)},${h} ${line} ${x(last[0]).toFixed(1)},${h}`;
  return `
  <svg class="spark" viewBox="0 0 ${W} ${h}" preserveAspectRatio="none" style="height:${h}px" aria-hidden="true">
    <polygon points="${area}" fill="${color}" opacity=".10"></polygon>
    <line x1="0" x2="${W}" y1="${y(r.prev_close).toFixed(1)}" y2="${y(r.prev_close).toFixed(1)}" class="ref-close"></line>
    <line x1="0" x2="${W}" y1="${y(q.open).toFixed(1)}" y2="${y(q.open).toFixed(1)}" class="ref-open"></line>
    <polyline points="${line}" fill="none" stroke="${color}" stroke-width="2" vector-effect="non-scaling-stroke"></polyline>
    <circle cx="${x(last[0]).toFixed(1)}" cy="${y(last[1]).toFixed(1)}" r="3.5" fill="${color}"></circle>
    ${[q.go, q.setup].filter((su) => su?.entry != null && slot(su.time) >= 0)
      .map((su) => `<circle cx="${x(su.time).toFixed(1)}" cy="${y(su.entry).toFixed(1)}" r="4" class="entry-dot"></circle>`).join("")}
  </svg>
  <div class="spark-axis ltr"><span>09:30</span><span class="muted" dir="rtl">קו מלא: פתיחה · מקווקו: סגירה קודמת</span><span>16:00</span></div>`;
}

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
    const stamp = (d) => d && `${d.generated_at}|${d.tracking?.updated_at || ""}`;
    const before = state.days[0]?.date && stamp(readJSON(LS.day(state.days[0].date), null)?.data);
    const mode = buttonMode();
    state.current = null;  // jump to the newest day
    await load();
    const fresh = state.data && stamp(state.data) !== before;
    if (!fresh) return toast("אין עדכון חדש: השוק סגור היום, או שהטרום-מסחר עוד לא התחיל (מ-11:05 שעון ישראל בחורף).");
    const t = state.data.tracking;
    return toast(t && mode !== "scan"
      ? (t.session === "closed" ? "המסחר נסגר · מחירי סגירה עודכנו" : `המחירים עודכנו · נכון ל-${t.as_of} ניו יורק`)
      : `הסריקה עודכנה · ${state.data.rows.length} מניות`);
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

function buttonMode() {
  const ny = nyNow();
  const today = state.current === ny.date ? state.data : readJSON(LS.day(ny.date), null)?.data;
  if (ny.weekend || ny.min < OPEN_MIN) return "scan";
  if (today?.tracking?.session === "closed") return "closed";
  return "track";
}

function scanLabel() {
  if (!state.scan) return { scan: "⚡ סרוק עכשיו", track: "↻ עדכן מחירים", closed: "✓ המסחר נסגר" }[buttonMode()];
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
  // The 1-minute bars only matter for today's live mode: keep them out of the cache of past days.
  const slim = day.date === nyNow().date || !data.tracking?.bars ? data : { ...data, tracking: { ...data.tracking, bars: undefined } };
  writeJSON(LS.day(day.date), { sha: day.sha, data: slim });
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
  liveSync();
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
    { n: r.big_gap ? "התאמה לשוק (גאפ גדול: מלא)" : "התאמה לשוק (SPY)", w: s.weight_market, f: r.big_gap ? 1 : r.market_align ?? 0.5 },
    { n: "ליד שיא/שפל שנתי", w: s.weight_levels, f: r.near_extreme ? 1 : 0 },
    ...(r.near_extreme && s.near_extreme_penalty ? [{ n: "ליד שיא/שפל שנתי (חלש היסטורית)", w: -s.near_extreme_penalty, f: 1, neg: true }] : []),
    { n: "חדשות", w: s.weight_news, f: r.news?.length ? 1 : 0 },
    ...(r.second_gap && s.second_gap_penalty ? [{ n: "גאפ שני ברציפות", w: -s.second_gap_penalty, f: 1, neg: true }] : []),
    ...(r.warnings || []).filter((w) => WARN[w] && cfg.rules?.warning_penalty)
      .map((w) => ({ n: WARN[w][0].replace("⚠ ", ""), w: -cfg.rules.warning_penalty, f: 1, neg: true })),
  ].filter((p) => p.w);
}

function filteredRows() {
  const f = state.filters;
  let rows = (state.data?.rows || []).slice();
  if (f.dir !== "all") rows = rows.filter((r) => r.direction === f.dir);
  if (f.trend) rows = rows.filter((r) => r.trend === r.direction);
  if (f.market && state.data?.market) rows = rows.filter((r) => r.market_align === 1);
  if (f.preferred) rows = rows.filter((r) => r.preferred);
  if (f.news) rows = rows.filter((r) => r.news?.length);
  if (f.watch) rows = rows.filter((r) => state.watch.has(r.symbol));
  if (f.q) {
    const q = f.q.trim().toUpperCase();
    rows = rows.filter((r) => r.symbol.includes(q) || (r.name || "").toUpperCase().includes(q));
  }
  const key = {
    score: (r) => r.score, gap: (r) => Math.abs(r.gap_pct), rvol: (r) => r.rvol || 0,
    move: (r) => (tq(r) ? withGap(r, tq(r)) : -1e9),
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
  state.live.mode = `${!!trk()}|${isLive()}|${!!state.live.view?.hole}|${!!state.live.feed}`;
  bindMain(app);
}

function topBar() {
  return `
  <header class="top">
    <div class="brand"><img src="icons/icon-192.png" alt=""><span>סורק גאפים</span></div>
    <div class="spacer"></div>
    <button class="scan-btn ${state.scan ? "busy" : ""} ${!state.scan && buttonMode() === "closed" ? "done" : ""}" data-act="scan" ${state.scan || buttonMode() === "closed" ? "disabled" : ""}>${scanLabel()}</button>
    <button class="icon-btn ${state.loading ? "spin" : ""}" data-act="refresh" aria-label="רענון"><span>⟳</span></button>
    <button class="icon-btn" data-act="trainer" aria-label="אימון" title="אימון על ימים אמיתיים"><span>🎓</span></button>
    <button class="icon-btn" data-act="journal" aria-label="יומן עסקאות" title="יומן עסקאות"><span>📒</span></button>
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
      <button class="icon-btn" data-act="newer" ${idx <= 0 ? "disabled" : ""} aria-label="יום הבא" title="יום הבא"><span>›</span></button>
      <select data-act="day" aria-label="בחירת יום">
        ${state.days.map((x) => `<option value="${x.date}" ${x.date === state.current ? "selected" : ""}>${esc(fmtDay(x.date))}</option>`).join("")}
      </select>
      <button class="icon-btn" data-act="older" ${idx >= state.days.length - 1 ? "disabled" : ""} aria-label="יום קודם" title="יום קודם"><span>‹</span></button>
    </div>
    ${dayMeta(d)}
    ${liveBadge()}
    ${trk(d)?.session === "closed" ? `<span class="badge">🔒 המסחר נסגר</span>`
      : isLive() ? ""
      : d.tracking ? `<span class="badge live">● מעקב במהלך המסחר</span>`
      : isLatest ? `<span class="badge live">● הסריקה האחרונה</span>` : ""}
    ${d.replay ? `<span class="badge warn">הרצה חוזרת על יום עבר</span>` : ""}
  </section>

  ${liveHole()}

  ${marketBar(d)}

  ${trk(d) ? trackingStats(rows) : `<section class="stats">
    <div class="stat"><div class="v num">${rows.length}</div><div class="l">עומדות בתנאים</div></div>
    <div class="stat"><div class="v num up">${ups}</div><div class="l">גאפ למעלה ▲</div></div>
    <div class="stat"><div class="v num down">${rows.length - ups}</div><div class="l">גאפ למטה ▼</div></div>
    <div class="stat hide-sm"><div class="v num">${withTrend}</div><div class="l">בכיוון המגמה</div></div>
    <div class="stat hide-sm"><div class="v num">${esc(fmtVol(d.stats?.scanned))}</div><div class="l">מניות נסרקו</div></div>
  </section>`}

  <section class="filters">
    <div class="seg" role="group" aria-label="כיוון">
      ${[["all", "הכל"], ["up", "▲ למעלה"], ["down", "▼ למטה"]]
        .map(([v, l]) => `<button data-dir="${v}" class="${f.dir === v ? "on" : ""}">${l}</button>`).join("")}
    </div>
    <button class="toggle ${f.trend ? "on" : ""}" data-tog="trend">✓ עם המגמה</button>
    ${d.market ? `<button class="toggle ${f.market ? "on" : ""}" data-tog="market">✓ עם השוק</button>` : ""}
    ${d.rows?.some((r) => "preferred" in r) ? `<button class="toggle ${f.preferred ? "on" : ""}" data-tog="preferred">⭐ מועדפות</button>` : ""}
    <button class="toggle ${f.news ? "on" : ""}" data-tog="news">📰 עם חדשות</button>
    <button class="toggle ${f.watch ? "on" : ""}" data-tog="watch">★ במעקב${watchedHere ? ` (${watchedHere})` : ""}</button>
    <span class="grow"></span>
    <input type="search" placeholder="חיפוש מניה" value="${esc(f.q)}" data-act="search" aria-label="חיפוש">
    <select data-act="sort" aria-label="מיון">
      ${[["score", "מיון: ציון"], ...(trk(d) ? [["move", "מיון: מהפתיחה"]] : []), ["gap", "מיון: גודל גאפ"], ["rvol", "מיון: נפח יחסי"], ["vol", "מיון: נפח טרום"], ["sym", "מיון: א-ב"]]
        .map(([v, l]) => `<option value="${v}" ${f.sort === v ? "selected" : ""}>${l}</option>`).join("")}
    </select>
  </section>

  ${gridHtml(rows, view)}

  ${droppedBlock(d)}

  <p class="foot">כלי סינון בלבד ואינו ייעוץ השקעות · נתונים: Alpaca (SIP, בעיכוב של 15 דקות${state.live.feed ? "; לייב: IEX בזמן אמת" : ""}) · גרסה ${VERSION}</p>`;
}

function gridHtml(rows, view) {
  return view.length
    ? `<section class="grid">${view.map(card).join("")}</section>`
    : `<div class="empty">${rows.length ? "אין מניות שמתאימות לסינון שבחרת." : "אף מניה לא עמדה בכל התנאים בבוקר הזה."}</div>`;
}

function dayMeta(d) {
  const t = trk(d);
  const asOf = t?.live ? "מחירים בזמן אמת" : t
    ? (t.session === "closed" ? "מחירי סגירה" : `מחירים נכון ל-<span class="ltr num">${esc(t.as_of)}</span>`) : "";
  return `<div class="daymeta">
      רשימה מטרום-מסחר עד <span class="ltr num">${esc(d.cutoff)}</span>${asOf ? ` · ${asOf}` : ""} · שעון ניו יורק${
      t?.live ? "" : ` · עודכן ${esc(ago(d.tracking?.updated_at || d.generated_at))}`}
    </div>`;
}

// Gaps of 3%+ that the scan left out, and why: so a stock that vanishes between scans is explained.
function droppedBlock(d) {
  const xs = d?.dropped || [];
  if (!xs.length) return "";
  const g = d.config?.gap || {};
  const why = (x) => ({
    too_big: `גאפ מעל ${g.max_gap_pct ?? 30}% (קיצוני מדי)`,
    volume: `נפח טרום-מסחר נמוך מהסף (${fmtVol(x.pm_volume)})`,
    rvol: `נפח יחסי ${x.rvol != null ? x.rvol.toFixed(1) + "x" : "—"}, הסף ${g.min_relative_volume ?? 2}x`,
    direction: "כיוון שלא נבחר בהגדרות",
  }[x.reason] || x.reason);
  return `<details class="dropped">
    <summary>עוד ${xs.length} גאפים מעל ${g.min_gap_pct ?? 3}% שלא נכנסו לרשימה, ולמה</summary>
    <div class="drows">${xs.map((x) => `<div class="drow">
      <b>${esc(x.symbol)}</b>
      <span class="ltr num ${x.gap_pct >= 0 ? "up" : "down"}">${fmtPct(x.gap_pct)}</span>
      <span class="muted">${esc(why(x))}</span></div>`).join("")}</div>
  </details>`;
}

function trackingStats(rows) {
  const qs = rows.map((r) => [r, tq(r)]).filter(([, q]) => q);
  const n = (st) => qs.filter(([, q]) => q.status === st).length;
  const avg = qs.length ? qs.reduce((a, [r, q]) => a + withGap(r, q), 0) / qs.length : null;
  return `<section class="stats">
    <div class="stat"><div class="v num">${rows.length}</div><div class="l">ברשימה של היום</div></div>
    <div class="stat"><div class="v num up">${n("holding")}</div><div class="l">✅ ממשיכות בכיוון הגאפ</div></div>
    <div class="stat"><div class="v num down">${n("fading")}</div><div class="l">↩ חוזרות</div></div>
    <div class="stat hide-sm"><div class="v num">${n("filled")}</div><div class="l">⛔ הגאפ נסגר</div></div>
    ${qs.some(([, q]) => q.setup) ? `<div class="stat hide-sm"><div class="v num">${qs.filter(([, q]) => ["signal", "target", "stopped"].includes(q.go?.state)).length} · ${qs.filter(([, q]) => ["signal", "target", "stopped"].includes(q.setup?.state)).length}</div><div class="l">סטאפים: 🚀 · 🎯</div></div>` : ""}
    <div class="stat hide-sm"><div class="v num ltr ${avg == null ? "" : avg >= 0 ? "up" : "down"}">${avg == null ? "—" : fmtPct(avg, 1)}</div><div class="l">ממוצע בכיוון הגאפ מהפתיחה</div></div>
  </section>`;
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

function trackingBlock(r) {
  const q = tq(r);
  if (!q) return `<div class="chips"><span class="chip">⏳ ${isLive() ? "ממתין לעסקה ראשונה ב-IEX" : "ממתין לנתוני המסחר (עיכוב של 15 דק׳)"}</span></div>`;
  const st = STATUS[q.status];
  const mv = q.change_from_open_pct;
  return `
    <div class="now">
      <span class="now-px ltr num">${fmtPrice(q.price)}</span>
      <span class="now-chg ${mv >= 0 ? "up" : "down"}"><span class="ltr num">${mv >= 0 ? "▲" : "▼"} ${fmtPct(mv)}</span> מהפתיחה</span>
      <span class="muted small now-sub">מהסגירה <span class="ltr num">${fmtPct(q.change_from_prev_close_pct)}</span></span>
    </div>
    ${sparkline(r, q)}
    <div class="chips">
      <span class="chip ${st.c}">${st.i} ${st.t}</span>
      ${setupChip(r, q)}
      ${q.status !== "filled" ? `<span class="chip">סגירת גאפ <b class="ltr num">${Math.round(q.gap_fill_pct)}%</b></span>` : ""}
      <span class="chip">פתיחה <b class="ltr num">${fmtPrice(q.open)}</b></span>
      <span class="chip">טווח <b class="ltr num">${fmtPrice(q.low)}–${fmtPrice(q.high)}</b></span>
    </div>`;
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
      <span class="px">טרום <b class="ltr num">${fmtPrice(r.price)}</b> · סגירה <span class="ltr num">${fmtPrice(r.prev_close)}</span></span>
      ${trk() ? "" : preChip(r)}
    </div>
    ${ruleChips(r) ? `<div class="chips rules">${ruleChips(r)}</div>` : ""}
    ${trk() ? trackingBlock(r) : `
    ${gapBar(r)}
    <div class="chips">
      <span class="chip">נפח יחסי <b class="ltr num">${r.rvol ? r.rvol.toFixed(1) + "x" : "—"}</b></span>
      <span class="chip">נפח טרום <b class="ltr num">${fmtVol(r.volume ?? r.pm_volume)}</b></span>
      <span class="chip ${withTrend ? "good" : against ? "bad" : ""}">מגמה ${TREND_HE[r.trend] || "—"}${withTrend ? " ✓" : ""}</span>
      ${r.spread_pct != null ? `<span class="chip">ספרד <b class="ltr num">${r.spread_pct.toFixed(2)}%</b></span>` : ""}
    </div>
    ${headline ? `<div class="headline">📰 <span dir="auto">${esc(headline)}</span></div>` : ""}`}
  </article>`;
}

// The live part of the detail sheet: refreshed in place while live mode runs, so the chart is left alone.
function detailTrack(r) {
  const q = tq(r);
  if (!q) return "";
  const cfg = state.data.config;
  const closed = trk()?.session === "closed";
  return `<div>
        <h3>מהלך היום · ${closed ? "נסגר" : `נכון ל-<span class="ltr num">${esc(q.last_time)}</span>`}
          · <span class="${STATUS[q.status].c === "good" ? "up" : "down"}">${STATUS[q.status].i} ${STATUS[q.status].t}</span></h3>
        <div class="spark-big">${sparkline(r, q, 150)}</div>
      </div>
      <div class="kv">
        <div><div class="l">${closed ? "מחיר סגירה" : "מחיר עכשיו"}</div><div class="v ltr num">${fmtPrice(q.price)}</div></div>
        <div><div class="l">שינוי מהפתיחה</div><div class="v ltr num ${q.change_from_open_pct >= 0 ? "up" : "down"}">${fmtPct(q.change_from_open_pct)}</div></div>
        <div><div class="l">שינוי מהסגירה הקודמת</div><div class="v ltr num ${q.change_from_prev_close_pct >= 0 ? "up" : "down"}">${fmtPct(q.change_from_prev_close_pct)}</div></div>
        <div><div class="l">פתיחה</div><div class="v ltr num">${fmtPrice(q.open)}</div></div>
        <div><div class="l">גאפ בפתיחה</div><div class="v ltr num">${fmtPct(q.open_gap_pct)}</div></div>
        <div><div class="l">סגירת הגאפ</div><div class="v ltr num">${Math.min(Math.round(q.gap_fill_pct), 100)}%</div></div>
      </div>
      ${q.go && q.go.state !== "none" ? setupBlock(r, q.go, GO, "🚀 גאפ אנד גו בפתיחה (סרטון 8)",
        `הנר הראשון של דקה נסגר בכיוון הגאפ: כניסה בסגירתו, סטופ מעבר לקצה שלו בתוספת <span class="ltr">${cfg?.tracking?.go_stop_atr ?? 0.1} ATR</span> (ומעבר למספר עגול קרוב). ברק נכנס כך ב-BIRK, בכמות קטנה מהרגיל כי זה מסוכן יותר. ${goHist(r, q.go)}`) : ""}
      ${q.setup ? setupBlock(r, q.setup, SETUP, "🎯 סטאפ אחרי תנועה נגדית",
        `זיהוי אוטומטי בנרות של דקה, ב-30 הדקות הראשונות ולא לפני 09:35: קודם נר נגד הגאפ, ואז הנר הראשון בכיוון הגאפ ששובר את הנר הקודם. ברק לא נכנס כשהמניה רצה ישר מהפתיחה, וגם לא בלונג כש-SPY בנר אדום (או בשורט כשהוא ירוק). ${HIST.setup}`) : ""}
      <p class="muted small">יעד ראשון 1:1 עם מימוש ${cfg?.tracking?.partial_pct ?? 75}%, והיתרה עם סטופ בנקודת הכניסה. סטופ נספר רק כשנר נסגר מעברו: ספייק שחזר הוא ניעור. ${isLive() ? "בלייב: נתוני IEX בזמן אמת (נפח חלקי)." : "זו המחשה בדיעבד (עיכוב 15 דק׳)."} סטאפ הוא לא איתות למסחר: ההחלטה שלך.
        <button class="linkbtn" data-act="journal-add" data-sym="${esc(r.symbol)}">📒 לרשום עסקה ביומן</button></p>`;
}

function setupBlock(r, su, MAP, title, note) {
  const cfg = state.data.config, x = MAP[su.state];
  return `<div>
        <h3>${title}${su.strong ? " · 💪" : ""}</h3>
        <div class="kv">
          <div><div class="l">מצב</div><div class="v ${x?.c === "good" ? "up" : x?.c === "bad" ? "down" : ""}">${x?.i || ""} ${x?.t || "—"}</div></div>
          ${su.entry != null ? `
          <div><div class="l">שעה ומחיר כניסה</div><div class="v ltr num">${esc(su.time)} @ ${fmtPrice(su.entry)}</div></div>
          <div><div class="l">סטופ (${r.direction === "up" ? "מתחת לנמוך" : "מעל הגבוה"})</div><div class="v ltr num">${fmtPrice(su.stop)}</div></div>
          ${su.target != null ? `<div><div class="l">יעד 1 (1:1, מימוש ${cfg?.tracking?.partial_pct ?? 75}%)</div><div class="v ltr num ${su.state === "target" ? "up" : ""}">${fmtPrice(su.target)}${su.target_at ? ` ✓ ${esc(su.target_at)}` : ""}</div></div>` : ""}
          ${su.state === "stopped" ? `<div><div class="l">יציאה בסטופ</div><div class="v ltr num down">${esc(su.stopped_at)} @ ${fmtPrice(su.exit ?? su.stop)}</div></div>` : ""}
          ${su.spike_at && su.state !== "stopped" ? `<div><div class="l">ספייק לסטופ (ניעור)</div><div class="v ltr num">⚡ ${esc(su.spike_at)}</div></div>` : ""}
          ${su.rest_out_at ? `<div><div class="l">היתרה חזרה לכניסה</div><div class="v ltr num">${esc(su.rest_out_at)}</div></div>` : ""}
          <div><div class="l">${su.state === "target" ? "תוצאה (מימוש + יתרה)" : "מאז הכניסה"}</div><div class="v ltr num ${su.result_pct >= 0 ? "up" : "down"}">${fmtPct(su.result_pct)}</div></div>
          ${su.market && SPY_CANDLE[su.market.candle] ? `<div><div class="l">נר SPY בכניסה (5 דק׳, <span class="ltr">${esc(su.market.candle_time)}</span>)</div><div class="v ${su.market.aligned === true ? "up" : su.market.aligned === false ? "down" : ""}">${SPY_CANDLE[su.market.candle].join(" ")}${su.market.aligned === false ? " · נגד העסקה" : su.market.aligned ? " · תומך" : ""}</div></div>` : ""}` : ""}
        </div>
        <p class="muted small">${note}</p>
      </div>`;
}

/* ---------------- detail sheet ---------------- */
function openDetail(sym) {
  const r = state.data?.rows?.find((x) => x.symbol === sym);
  if (!r || !symOk(r.symbol)) return;
  const cfg = state.data.config;
  const parts = scoreParts(r, cfg);
  const watched = state.watch.has(r.symbol);
  const q = tq(r);
  const cur = q ? q.price : r.price;
  const levels = [
    { n: "גבוה טרום-מסחר", v: r.pm_high },
    q ? { n: "מחיר טרום-מסחר", v: r.price } : null,
    { n: q ? (trk()?.session === "closed" ? "מחיר סגירה" : "מחיר עכשיו") : "מחיר טרום-מסחר", v: cur, cur: true },
    { n: "פתיחה", v: q?.open },
    { n: "גבוה יומי", v: q?.high },
    { n: "נמוך יומי", v: q?.low },
    { n: "נמוך טרום-מסחר", v: r.pm_low },
    { n: "סגירה קודמת", v: r.prev_close },
    { n: `ממוצע נע ${cfg?.trend?.sma_short ?? 20}`, v: r.sma_short },
    { n: `ממוצע נע ${cfg?.trend?.sma_long ?? 50}`, v: r.sma_long },
    { n: "שיא שנתי", v: r.high_52w },
    { n: "שפל שנתי", v: r.low_52w },
    { n: "🚀 סטופ גאפ אנד גו", v: q?.go?.stop },
    { n: "🚀 יעד 1 (1:1)", v: q?.go?.target },
    { n: "🎯 סטופ אחרי תנועה נגדית", v: q?.setup?.stop },
    { n: "🎯 יעד 1 (1:1)", v: q?.setup?.target },
  ].filter((l) => l && l.v != null).sort((a, b) => b.v - a.v);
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

      <div data-live-detail="${esc(r.symbol)}">${detailTrack(r)}</div>
      <h3 style="margin-bottom:-8px">נתוני הסריקה (טרום-מסחר)</h3>
      <div class="kv">
        <div><div class="l">מחיר טרום (${esc(r.pm_last_time || "")})</div><div class="v ltr num">${fmtPrice(r.price)}</div></div>
        <div><div class="l">סגירה קודמת</div><div class="v ltr num">${fmtPrice(r.prev_close)}</div></div>
        <div><div class="l">פער בדולרים</div><div class="v ltr num ${r.direction}">${fmtPrice(r.price - r.prev_close)}</div></div>
        <div><div class="l">נפח טרום-מסחר</div><div class="v ltr num">${fmtVol(r.pm_volume)}</div></div>
        <div><div class="l">נפח יחסי</div><div class="v ltr num">${r.rvol ? r.rvol.toFixed(1) + "x" : "—"}</div></div>
        <div><div class="l">נפח יומי ממוצע</div><div class="v ltr num">${fmtVol(r.avg_volume)}</div></div>
        <div><div class="l">טווח טרום-מסחר</div><div class="v ltr num">${fmtPrice(r.pm_low)}–${fmtPrice(r.pm_high)}</div></div>
        <div><div class="l">מגמה</div><div class="v ${r.trend === r.direction ? "up" : ""}">${TREND_HE[r.trend] || "—"}${r.trend === r.direction ? " ✓" : ""}</div></div>
        <div><div class="l">ספרד (IEX)</div><div class="v ltr num">${r.spread_pct != null ? r.spread_pct.toFixed(2) + "%" : "—"}</div></div>
        ${"prev_gap_pct" in r ? `<div><div class="l">גאפ אתמול</div><div class="v ltr num ${r.second_gap ? "down" : ""}">${r.prev_gap_pct != null ? fmtPct(r.prev_gap_pct) : "—"}${r.second_gap ? " ⚠" : ""}</div></div>` : ""}
        ${"market_align" in r ? `<div><div class="l">השוק (${esc(state.data.market?.symbol || "SPY")})</div><div class="v ${r.market_align === 1 ? "up" : r.market_align === 0 ? "down" : ""}">${r.market_align === 1 ? "עם השוק ✓" : r.market_align === 0 ? (r.big_gap ? "נגד השוק · גאפ גדול" : "נגד השוק ⚠") : "שוק שטוח"}</div></div>` : ""}
        ${r.from_extreme_pct != null ? `<div><div class="l">${r.direction === "up" ? "מרחק משיא שנתי" : "מרחק משפל שנתי"}</div><div class="v ltr num ${r.near_extreme ? "up" : ""}">${fmtPct(r.from_extreme_pct)}</div></div>` : ""}
      </div>

      <div>
        <h3>רמות מפתח</h3>
        <div class="levels">${levels.map((l) => `
          <div class="lv ${l.cur ? "cur" : ""}"><span class="n">${esc(l.n)}</span>
            <span class="ltr num">${fmtPrice(l.v)}</span>
            <span class="ltr num muted" style="min-width:64px;text-align:left">${l.cur ? "" : fmtPct(((l.v - cur) / cur) * 100, 1)}</span>
          </div>`).join("")}
        </div>
      </div>

      ${parts ? `<div>
        <h3>פירוק הציון · <span class="ltr num">${Math.round(r.score)}/100</span></h3>
        <div class="scorebar">${parts.map((p) => `
          <div class="r ${p.neg ? "neg" : ""}"><span>${p.n}</span><div class="bar"><i style="width:${p.f * 100}%"></i></div>
          <span class="ltr num muted">${p.neg ? p.w : `${Math.round(p.w * p.f)}/${p.w}`}</span></div>`).join("")}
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
  root.oninput = null;
  document.body.style.overflow = "hidden";
  if (location.hash !== "#sheet") history.pushState({ sheet: true }, "", "#sheet");
  root.onclick = (e) => {
    const star = e.target.closest("[data-star]");
    if (star) return toggleWatch(star.dataset.star, star);
    const add = e.target.closest("[data-act=journal-add]");
    if (add) return openJournal(prefillFor(add.dataset.sym));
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

/* ---------------- trade journal (on this device only) ----------------
 * The backtest found no edge in the mechanical rules, so the open question is whether YOUR decisions
 * have one. Every trade (paper too) goes here; the summary answers that after 50-100 trades. */
const SETUP_HE = { go: "🚀 גאפ אנד גו", setup: "🎯 אחרי תנועה נגדית", other: "אחר" };
const journal = () => readJSON(LS.journal, []);
const saveJournal = (list) => writeJSON(LS.journal, list);
const num = (v) => (v === "" || v == null || Number.isNaN(+v) ? null : +v);

function tradeCalc(t) {
  const sgn = t.side === "long" ? 1 : -1;
  const risk = t.stop != null ? Math.abs(t.entry - t.stop) : null;
  if (t.exit == null) return { open: true, risk, riskUsd: risk != null && t.shares ? risk * t.shares : null };
  const per = (t.exit - t.entry) * sgn;
  return { open: false, risk, R: risk ? per / risk : null, pnl: t.shares ? per * t.shares : null,
    riskUsd: risk != null && t.shares ? risk * t.shares : null };
}

function journalSummary(list) {
  const done = list.map((t) => ({ t, c: tradeCalc(t) })).filter((x) => !x.c.open);
  const line = (xs, name) => {
    if (!xs.length) return "";
    const rs = xs.filter((x) => x.c.R != null).map((x) => x.c.R);
    const wins = xs.filter((x) => (x.c.R ?? x.c.pnl ?? 0) > 0).length;
    const pnl = xs.reduce((a, x) => a + (x.c.pnl || 0), 0);
    const avg = rs.length ? rs.reduce((a, b) => a + b, 0) / rs.length : null;
    return `<div class="jrow"><b>${name}</b><span class="ltr num">${xs.length}</span>
      <span class="ltr num">${Math.round((wins / xs.length) * 100)}%</span>
      <span class="ltr num ${avg == null ? "" : avg >= 0 ? "up" : "down"}">${avg == null ? "—" : `${avg >= 0 ? "+" : ""}${avg.toFixed(2)}R`}</span>
      <span class="ltr num ${pnl >= 0 ? "up" : "down"}">${pnl >= 0 ? "+" : "−"}$${Math.abs(pnl).toFixed(0)}</span></div>`;
  };
  if (!done.length) return `<p class="muted">עדיין אין עסקאות סגורות. אחרי 50 עד 100 עסקאות יהיה אפשר לראות אם ההחלטות שלך עושות יותר טוב מהמערכת (‎−0.15R‎ אחרי עמלות בסטאפ אחרי תנועה נגדית).</p>`;
  const plan = done.filter((x) => x.t.followed), off = done.filter((x) => !x.t.followed);
  return `<div class="jsum">
    <div class="jrow head"><span></span><span>עסקאות</span><span>הצלחה</span><span>ממוצע</span><span>רווח</span></div>
    ${line(done, "הכול")}
    ${Object.keys(SETUP_HE).map((k) => line(done.filter((x) => x.t.setup === k), SETUP_HE[k])).join("")}
    ${line(plan, "לפי התוכנית")}${line(off, "סטיתי מהתוכנית")}
  </div>
  ${done.length < 50 ? `<p class="muted small">${done.length} עסקאות סגורות. מתחת ל-50 המספרים עדיין רועשים מאוד.</p>` : ""}`;
}

function prefillFor(sym) {
  const r = state.data?.rows?.find((x) => x.symbol === sym);
  if (!r) return { sym };
  const q = tq(r);
  const su = [q?.go, q?.setup].find((x) => x?.entry != null);
  return { sym, side: r.direction === "up" ? "long" : "short", setup: su ? (su === q?.go ? "go" : "setup") : "other",
    entry: su?.entry, stop: su?.stop, target: su?.target };
}

function journalForm(t = {}) {
  const v = (x) => (x == null ? "" : esc(String(x)));
  const f = (id, label, val, type = "number", extra = "") =>
    `<div class="field"><label for="j-${id}">${label}</label><input id="j-${id}" type="${type}" ${type === "number" ? 'step="any" inputmode="decimal"' : ""} value="${v(val)}" ${extra}></div>`;
  return `<form class="jform" data-id="${v(t.id)}" onsubmit="return false">
    <div class="jgrid">
      ${f("date", "תאריך", t.date || nyNow().date, "date")}
      ${f("sym", "מניה", t.sym, "text", 'autocapitalize="characters" spellcheck="false" maxlength="10"')}
      <div class="field"><label for="j-side">כיוון</label><select id="j-side">
        <option value="short" ${t.side === "short" ? "selected" : ""}>שורט</option>
        <option value="long" ${t.side === "long" ? "selected" : ""}>לונג</option></select></div>
      <div class="field"><label for="j-setup">סטאפ</label><select id="j-setup">
        ${Object.entries(SETUP_HE).map(([k, n]) => `<option value="${k}" ${t.setup === k ? "selected" : ""}>${n}</option>`).join("")}</select></div>
      ${f("shares", "כמות מניות", t.shares)}
      ${f("entry", "מחיר כניסה", t.entry)}
      ${f("stop", "סטופ", t.stop)}
      ${f("target", "יעד", t.target)}
      ${f("exit", "מחיר יציאה ממוצע (ריק = פתוחה)", t.exit)}
    </div>
    <label class="check"><input id="j-followed" type="checkbox" ${t.followed !== false ? "checked" : ""}> עבדתי לפי התוכנית (כניסה, סטופ ויעד כמו שתכננתי)</label>
    <div class="field"><label for="j-note">הערות: למה נכנסתי, מה קרה, מה למדתי</label><textarea id="j-note" rows="3" dir="auto">${v(t.note)}</textarea></div>
    <div class="row">
      <button class="btn primary" data-act="j-save">${t.id ? "עדכון" : "שמירה"}</button>
      ${t.id ? `<button class="btn" data-act="j-new">עסקה חדשה</button>` : ""}
      <span class="muted small" data-jcalc></span>
    </div>
  </form>`;
}

function journalList(list) {
  if (!list.length) return "";
  return `<div class="jlist">${list.slice().sort((a, b) => (b.date + b.id).localeCompare(a.date + a.id)).map((t) => {
    const c = tradeCalc(t);
    return `<div class="jitem">
      <div><b class="ltr">${esc(t.sym)}</b> · ${t.side === "long" ? "לונג" : "שורט"} · ${SETUP_HE[t.setup] || ""}${t.followed ? "" : " · <span class=\"down\">סטיתי</span>"}
        <div class="muted small"><span class="ltr num">${esc(t.date)}</span> · <span class="ltr num">${t.shares ?? "—"} @ ${fmtPrice(t.entry)}</span> · סטופ <span class="ltr num">${fmtPrice(t.stop)}</span>${t.note ? ` · <span dir="auto">${esc(t.note.slice(0, 80))}</span>` : ""}</div></div>
      <div class="jres">${c.open ? `<span class="chip">פתוחה</span>`
        : `<span class="ltr num ${(c.R ?? c.pnl) >= 0 ? "up" : "down"}">${c.R != null ? `${c.R >= 0 ? "+" : ""}${c.R.toFixed(2)}R` : ""}${c.pnl != null ? ` · ${c.pnl >= 0 ? "+" : "−"}$${Math.abs(c.pnl).toFixed(0)}` : ""}</span>`}
        <button class="linkbtn" data-jedit="${esc(t.id)}">עריכה</button>
        <button class="linkbtn danger" data-jdel="${esc(t.id)}">מחיקה</button></div>
    </div>`;
  }).join("")}</div>`;
}

function journalCsv(list) {
  const cols = ["date", "sym", "side", "setup", "shares", "entry", "stop", "target", "exit", "followed", "R", "pnl", "note"];
  const cell = (x) => { const s = x == null ? "" : String(x); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const rows = list.map((t) => { const c = tradeCalc(t); return cols.map((k) => cell(k === "R" ? c.R?.toFixed(3) : k === "pnl" ? c.pnl?.toFixed(2) : t[k])).join(","); });
  return "﻿" + [cols.join(","), ...rows].join("\n");
}

function openJournal(prefill = null) {
  const list = journal();
  openSheet(`
    <header><div class="title"><div class="sym">📒 יומן עסקאות</div><div class="name">נשמר רק במכשיר הזה</div></div>
      <button class="icon-btn" data-act="close" aria-label="סגירה"><span>✕</span></button></header>
    <div class="body">
      <div class="panel" style="margin:0"><b>הסיכום שלך</b>${journalSummary(list)}</div>
      <div class="panel" style="margin:0"><b>${prefill?.id ? "עריכת עסקה" : "עסקה חדשה"}</b>${journalForm(prefill || {})}</div>
      ${journalList(list)}
      <div class="row">${list.length ? `<button class="btn" data-act="j-csv">ייצוא ל-CSV</button>` : ""}</div>
      <p class="foot">R = הרווח או ההפסד ביחידות של הסיכון (המרחק מהכניסה לסטופ). ‎+1R‎ = הרווחת כמו שסיכנת.</p>
    </div>`);
  const root = $("#sheet-root");
  const prev = root.onclick;
  const read = () => {
    const g = (id) => $(`#j-${id}`, root)?.value ?? "";
    return { id: $(".jform", root).dataset.id || `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, date: g("date"), sym: g("sym").trim().toUpperCase(),
      side: g("side"), setup: g("setup"), shares: num(g("shares")), entry: num(g("entry")), stop: num(g("stop")),
      target: num(g("target")), exit: num(g("exit")), followed: $("#j-followed", root).checked, note: g("note").trim() };
  };
  const calc = () => {
    if (!$(".jform", root)) return;
    const t = read(), out = $("[data-jcalc]", root);
    if (!out || t.entry == null || t.stop == null) { if (out) out.textContent = ""; return; }
    const c = tradeCalc(t);
    out.innerHTML = [c.riskUsd != null ? `סיכון <span class="ltr num">$${c.riskUsd.toFixed(0)}</span>` : "",
      t.target != null && c.risk ? `יחס <span class="ltr num">1:${(Math.abs(t.target - t.entry) / c.risk).toFixed(1)}</span>` : "",
      c.R != null ? `תוצאה <span class="ltr num">${c.R >= 0 ? "+" : ""}${c.R.toFixed(2)}R</span>` : ""].filter(Boolean).join(" · ");
  };
  root.oninput = calc;
  calc();
  root.onclick = (e) => {
    if (e.target.closest("[data-act=j-save]")) {
      const t = read();
      if (!symOk(t.sym) || t.entry == null || !t.date) return toast("חסרים מניה, תאריך או מחיר כניסה");
      if (t.stop != null && (t.side === "long" ? t.stop >= t.entry : t.stop <= t.entry)) return toast(t.side === "long" ? "בלונג הסטופ מתחת לכניסה" : "בשורט הסטופ מעל הכניסה");
      const all = journal().filter((x) => x.id !== t.id);
      saveJournal([...all, t]);
      toast(`${t.sym} נשמרה ביומן`);
      return openJournal();
    }
    if (e.target.closest("[data-act=j-new]")) return openJournal();
    const ed = e.target.closest("[data-jedit]");
    if (ed) return openJournal(journal().find((x) => x.id === ed.dataset.jedit));
    const del = e.target.closest("[data-jdel]");
    if (del) {
      const t = journal().find((x) => x.id === del.dataset.jdel);
      if (t && confirm(`למחוק את ${t.sym} מ-${t.date}?`)) { saveJournal(journal().filter((x) => x.id !== t.id)); openJournal(); }
      return;
    }
    if (e.target.closest("[data-act=j-csv]")) {
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([journalCsv(journal())], { type: "text/csv" }));
      a.download = `gap-journal-${nyNow().date}.csv`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      return;
    }
    prev(e);
  };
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

const LIVE_STATUS_HE = {
  live: "מחובר ✓ מחירים בזמן אמת.",
  connecting: "מתחבר…",
  error: "החיבור נפל, מנסה שוב אוטומטית.",
  limit: "Alpaca מאפשרים חיבור לייב אחד בכל פעם, והוא פתוח כבר במכשיר או בלשונית אחרת. מנסה שוב כל 30 שניות.",
  badkey: "Alpaca דחו את המפתח. צריך להדביק אותו מחדש.",
};
function liveForm() {
  const { key, secret } = liveCreds();
  const off = localStorage.getItem(LS.liveOff) === "1";
  const f = state.live.feed;
  const status = !key ? "" : off ? "הלייב כבוי." : f && LIVE_STATUS_HE[f.status]
    || "המפתח שמור. הלייב מתחבר לבד בימי מסחר מ-04:00 עד 16:00 ניו יורק (מ-11:00 עד 23:00 שעון ישראל), כשהסריקה של היום פתוחה.";
  return `
  <b>לייב בזמן אמת (Alpaca, בורסת IEX)</b>
  <p class="muted small" style="margin:6px 0 0">מחירים בזמן אמת, בחינם, ישירות מ-Alpaca לטאבלט. הכניסה, היעד והסטופ מחושבים כאן בכל שנייה, ויש התראה בצליל וברטט על כניסה חדשה.
    IEX היא בורסה אחת: המחיר כמעט זהה לשוק, אבל הנפח חלקי.</p>
  <div class="field">
    <label for="f-akey">API Key ID</label>
    <input id="f-akey" type="password" autocomplete="off" spellcheck="false" placeholder="PK…" value="${esc(key)}">
  </div>
  <div class="field">
    <label for="f-asec">Secret Key</label>
    <input id="f-asec" type="password" autocomplete="off" spellcheck="false" value="${esc(secret)}">
    <small>נשמר רק במכשיר הזה. לא מדביקים אותו בשום מקום אחר, גם לא בצ'אט.</small>
  </div>
  <label class="check"><input type="checkbox" id="f-live" ${off ? "" : "checked"}> לייב פעיל</label>
  <div class="row">
    <button class="btn primary" data-act="live-save">שמירה ובדיקה</button>
    ${key ? `<button class="btn danger" data-act="live-del">מחיקת המפתח</button>` : ""}
  </div>
  <p class="muted" data-live-out style="min-height:1.4em">${esc(status)}</p>
  <details class="help">
    <summary>איפה מוצאים את המפתח</summary>
    <ol>
      <li>אותו מפתח של הסורק עובד גם כאן (ב-GitHub הוא שמור כ-<code>ALPACA_KEY_ID</code> ו-<code>ALPACA_SECRET_KEY</code>, אבל GitHub לא מציג אותו שוב). אם שמרת אותו בצד, מדביקים אותו כאן.</li>
      <li>אם לא: נכנסים ל-<a href="https://app.alpaca.markets" target="_blank" rel="noopener">app.alpaca.markets</a>, בוחרים בחשבון <b>Paper</b>, ובכרטיס <b>API Keys</b> בדף הבית יוצרים מפתח.</li>
      <li>⚠ מפתח חדש יכול לבטל את הקודם. אם זה קורה, מעדכנים גם את שני ה-Secrets ב-GitHub (<span dir="ltr">Gap-Scanner → Settings → Secrets and variables → Actions</span>), אחרת הסורק יפסיק לעבוד.</li>
      <li>רק מפתח של <b>Paper</b> (מתחיל ב-<code>PK</code>). מפתח של חשבון כסף אמיתי (<code>AK</code>) לא נשמר כאן.</li>
    </ol>
  </details>`;
}

async function saveLiveKey(root) {
  const key = $("#f-akey", root).value.trim(), secret = $("#f-asec", root).value.trim();
  const on = $("#f-live", root).checked;
  const out = $("[data-live-out]", root);
  if (/^AK/i.test(key)) { out.textContent = "זה מפתח של חשבון כסף אמיתי. כאן מדביקים רק מפתח של Paper (מתחיל ב-PK)."; return; }
  if (!key || !secret) { out.textContent = "צריך גם API Key ID וגם Secret Key."; return; }
  localStorage.setItem(LS.liveOff, on ? "0" : "1");
  const old = liveCreds();
  if (!on) { if (old.key) liveSync(); render(); out.textContent = "הלייב כבוי."; return; }
  out.textContent = "בודק את המפתח מול Alpaca…";
  // The free plan allows one live connection: close ours before the check.
  if (state.live.feed) { saveLive(); state.live.feed.stop(); state.live.feed = null; await new Promise((r) => setTimeout(r, 1500)); }
  const res = await Live.testKey(key, secret);
  if (res === "badkey") { out.textContent = "Alpaca דחו את המפתח. בדוק שהעתקת את שניהם במלואם, בלי רווחים."; liveSync(); return; }
  localStorage.setItem(LS.alpacaKey, key);
  localStorage.setItem(LS.alpacaSecret, secret);
  out.textContent = {
    ok: "המפתח תקין ✓ הלייב יתחבר לבד בימי מסחר מ-04:00 עד 16:00 ניו יורק, כשהסריקה של היום פתוחה.",
    limit: "המפתח נשמר, אבל יש כבר חיבור לייב פתוח (במכשיר אחר?). ננסה שוב אוטומטית.",
    network: "המפתח נשמר, אבל לא הצלחתי להתחבר כרגע. ננסה שוב אוטומטית.",
  }[res];
  liveSync();
  render();
}

function openSettings() {
  openSheet(`
    <header><div class="title"><div class="sym">הגדרות</div></div>
      <button class="icon-btn" data-act="close" aria-label="סגירה"><span>✕</span></button></header>
    <div class="body">
      <div class="panel" style="margin:0">${settingsForm(false)}</div>
      <div class="panel" style="margin:0" data-live-form>${liveForm()}</div>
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
    if (e.target.closest("[data-act=live-save]")) return saveLiveKey(root);
    if (e.target.closest("[data-act=live-del]")) {
      for (const k of [LS.alpacaKey, LS.alpacaSecret, LS.liveOff]) localStorage.removeItem(k);
      liveSync(); render(); toast("מפתח הלייב נמחק מהמכשיר"); closeSheet(); return;
    }
    if (e.target.closest("[data-act=clear]")) { clearCache(); toast("הנתונים השמורים נוקו"); closeSheet(); load(); return; }
    prev(e);
  };
}

/* ---------------- live mode (Alpaca IEX WebSocket, see live.js) ---------------- */
const liveCreds = () => ({ key: localStorage.getItem(LS.alpacaKey) || "", secret: localStorage.getItem(LS.alpacaSecret) || "" });
const liveOn = () => { const c = liveCreds(); return !!(c.key && c.secret) && localStorage.getItem(LS.liveOff) !== "1"; };

// Latest live price of a symbol today (premarket included), or null.
function livePre(sym) {
  const v = state.live.view;
  return v && v.date === state.data?.date ? v.pre[sym] || null : null;
}

function preChip(r) {
  const p = livePre(r.symbol);
  if (!p) return "";
  const g = ((p.price - r.prev_close) / r.prev_close) * 100;
  const min = state.data?.config?.gap?.min_gap_pct ?? 3;
  const weak = (r.direction === "up" ? g : -g) < min;
  return `<span class="live-px" title="מחיר לייב (IEX) ב-${esc(p.time)}">לייב <b class="ltr num">${fmtPrice(p.price)}</b>
    <span class="ltr num ${g >= 0 ? "up" : "down"}">${fmtPct(g)}</span>${weak ? ` <span class="down">⚠ מתחת ל-<span class="ltr num">${min}%</span></span>` : ""}</span>`;
}

const LIVE_ST = {
  live: ["live", "● לייב"],
  connecting: ["", "◌ מתחבר ללייב…"],
  error: ["warn", "⚠ הלייב מנותק, מנסה שוב"],
  limit: ["warn", "⚠ הלייב פתוח במכשיר אחר"],
  badkey: ["warn", "⚠ מפתח לייב לא תקין"],
};
function liveBadge() {
  const f = state.live.feed;
  const st = f && LIVE_ST[f.status];
  if (!st) return `<span class="livebadge" hidden></span>`;
  const at = f.status === "live" && f.lastAt
    ? ` <span class="ltr num">${new Date(f.lastAt).toLocaleTimeString("en-GB", { timeZone: "America/New_York" })}</span>` : "";
  return `<button class="badge livebadge ${st[0]}" data-act="settings" title="לייב: IEX בזמן אמת דרך Alpaca">${st[1]}${at}</button>`;
}

function liveHole() {
  const h = isLive() && state.live.view?.hole;
  if (!h) return `<div class="livehole" hidden></div>`;
  return `<div class="banner livehole">חסרים נתוני לייב בין <span class="ltr num">${h.from}</span> ל-<span class="ltr num">${h.to}</span> (האפליקציה הייתה סגורה).
    הכפתור <b>↻ עדכן מחירים</b> ממלא אותם מהנתונים המעוכבים, עד לפני 15 דק׳.</div>`;
}

// Today's tracking from the scanner's delayed minutes plus the live ones, with the same logic as the scanner.
function computeLive() {
  const L = state.live, d = state.data, f = L.feed, ny = nyNow();
  L.computedAt = Date.now();
  L.dirty = false;
  if (!d || !f || f.date !== d.date || d.date !== ny.date) { L.view = null; return; }
  const now = Math.min(ny.min, Live.CLOSE);
  const open = ny.min >= Live.OPEN;
  const base = d.tracking?.bars || {};
  const tcfg = d.config?.tracking || {};
  const spy = d.market?.symbol || "SPY";
  const quotes = {}, pre = {};
  const series = (sym) => {
    const { done, cur } = f.view(sym, now);
    const bars = Live.merge(base[sym], done);
    const last = cur || bars[bars.length - 1];
    if (last) pre[sym] = { price: last.c, time: Live.hhmm(last.m) };
    return { bars, cur };
  };
  const rows = (d.rows || []).filter((r) => symOk(r.symbol));
  for (const r of rows) {
    const { bars, cur } = series(r.symbol);
    const q = open && Live.trackQuote(bars, r, now, tcfg, cur);
    if (q) quotes[r.symbol] = q;
    else if (d.tracking?.quotes?.[r.symbol]) quotes[r.symbol] = d.tracking.quotes[r.symbol];
  }
  const s = series(spy);
  let market = null, hole = null;
  if (open) {
    market = Live.marketQuote(s.bars, now, d.market?.prev_close, s.cur) || d.tracking?.market || null;
    const sess = s.bars.filter((b) => b.m >= Live.OPEN && b.m < now);
    for (const r of rows) {
      for (const su of [quotes[r.symbol]?.setup, quotes[r.symbol]?.go]) {
        if (su?.time && !su.market && quotes[r.symbol] !== d.tracking?.quotes?.[r.symbol]) su.market = Live.marketAt(sess, su.time, r.direction === "up");
      }
    }
    // SPY trades every minute: a run of missing SPY minutes means the app was closed then.
    const have = new Set(sess.map((b) => b.m));
    for (let m = Live.OPEN; m < now - 1; m++) {
      if (have.has(m)) continue;
      let e = m; while (e + 1 < now && !have.has(e + 1)) e++;
      if (e - m >= 2) { hole = { from: Live.hhmm(m), to: Live.hhmm(e + 1) }; break; }
      m = e;
    }
  }
  L.view = { date: d.date, live: true, as_of: Live.hhmm(now), session: ny.min >= Live.CLOSE ? "closed" : "open",
    updated_at: f.lastAt ? new Date(f.lastAt).toISOString() : null, market, quotes, pre, hole };
  liveAlerts(L.view, ny);
}

// A new entry, target or stop since the last check: a toast, a beep and a vibration.
function liveAlerts(view, ny) {
  const L = state.live, next = {};
  for (const [sym, q] of Object.entries(view.quotes)) next[sym] = { setup: q.setup?.state || "", go: q.go?.state || "" };
  const prev = L.prev;
  L.prev = next;
  if (!prev) return;
  const partial = state.data.config?.tracking?.partial_pct ?? 75;
  for (const r of state.data.rows || []) {
    for (const key of ["go", "setup"]) {
      const su = view.quotes[r.symbol]?.[key];
      if (!su || prev[r.symbol]?.[key] === su.state) continue;
      const at = { signal: su.time, target: su.target_at, stopped: su.stopped_at }[su.state];
      if (!at || ny.min - Live.toMin(at) > 3) continue;   // only what just happened, not history filled in late
      const side = r.direction === "up" ? "לונג" : "שורט";
      const name = key === "go" ? `🚀 גאפ אנד גו${su.strong ? " 💪" : ""}` : "🎯 סטאפ";
      const msg = {
        signal: `${name} ${r.symbol}: ${side} ${su.time} @ ${fmtPrice(su.entry)} · סטופ ${fmtPrice(su.stop)}${su.market?.aligned === false ? " · ⚠ SPY נגד" : ""}`,
        target: `🏁 ${r.symbol}: הגיעה ליעד 1:1 (${fmtPrice(su.target)}) · לממש ${partial}% ולהזיז סטופ לכניסה`,
        stopped: `🛑 ${r.symbol}: נר נסגר מעבר לסטופ ${fmtPrice(su.stop)}`,
      }[su.state];
      toast(msg, 9000);
      beep(su.state);
      try { navigator.vibrate?.(su.state === "stopped" ? [400] : [200, 100, 200]); } catch {}
    }
  }
}

// Sound needs a tap first (browser rule): the first tap anywhere unlocks it.
let audioCtx = null;
document.addEventListener("pointerdown", () => {
  try { audioCtx ||= new (window.AudioContext || window.webkitAudioContext)(); if (audioCtx.state === "suspended") audioCtx.resume(); } catch {}
}, { passive: true });
function beep(kind) {
  if (!audioCtx) return;
  const tones = kind === "stopped" ? [330] : kind === "target" ? [660, 990] : [880, 880];
  tones.forEach((hz, i) => {
    const t = audioCtx.currentTime + i * 0.22, o = audioCtx.createOscillator(), g = audioCtx.createGain();
    o.frequency.value = hz;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.25, t + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.18);
    o.connect(g).connect(audioCtx.destination);
    o.start(t); o.stop(t + 0.2);
  });
}

function saveLive() {
  const f = state.live.feed;
  if (!f?.date) return;
  writeJSON(LS.live(f.date), f.dump());
  state.live.savedAt = Date.now();
  for (let i = localStorage.length - 1; i >= 0; i--) {
    const k = localStorage.key(i);
    if (k && k.startsWith("gs.live.") && k !== LS.live(f.date)) localStorage.removeItem(k);
  }
}

// Connect while today's list is on screen, from 04:00 to 16:05 New York time; disconnect otherwise.
function liveSync() {
  const L = state.live, d = state.data, ny = nyNow();
  const today = d && d.date === ny.date;
  const { key, secret } = liveCreds();
  if (!liveOn() || !today) {
    if (L.feed) { saveLive(); L.feed.stop(); if (!liveOn()) { L.feed = null; L.view = null; } }
    L.dirty = true;
    return;
  }
  if (L.feed && (L.feed.key !== key || L.feed.secret !== secret)) { L.feed.stop(); L.feed = null; }
  if (!L.feed) L.feed = new Live.Feed({ key, secret, onData: () => { L.dirty = true; }, onStatus: () => { L.dirty = true; } });
  if (L.feed.date !== d.date) { L.prev = null; L.feed.load(d.date, readJSON(LS.live(d.date), null)); }
  const hours = !ny.weekend && ny.min >= Live.PRE && ny.min < Live.CLOSE + 5 && document.visibilityState === "visible";
  if (!hours || L.feed.status === "badkey") {
    if (L.feed.status !== "badkey" && L.feed.status !== "off") { saveLive(); L.feed.stop(); }
    L.dirty = true;
    return;
  }
  const spy = d.market?.symbol || "SPY";
  const syms = [...new Set([...(d.rows || []).map((r) => r.symbol).filter(symOk), spy])].slice(0, 30);
  L.feed.start(syms);
  L.dirty = true;
}

// Refresh the parts that move, in place; a full render only when the layout changes.
function paintLive() {
  const app = $("#app");
  if (!state.data || !$("main", app)) return;
  const d = state.data;
  const mode = `${!!trk(d)}|${isLive()}|${!!state.live.view?.hole}|${!!state.live.feed}`;
  if (mode !== state.live.mode) { state.live.mode = mode; return render(); }
  const swap = (sel, html) => { const el = $(sel, app); if (el) el.outerHTML = html; };
  swap(".livebadge", liveBadge());
  swap(".daymeta", dayMeta(d));
  swap(".livehole", liveHole());
  const mb = marketBar(d);
  if (mb) swap(".market", mb);
  if (trk(d)) swap(".stats", trackingStats(d.rows || []));
  const grid = $(".grid, .empty", app);
  if (grid && !grid.contains(document.activeElement)) grid.outerHTML = gridHtml(d.rows || [], filteredRows());
  const det = $("[data-live-detail]");
  if (det) {
    const r = d.rows?.find((x) => x.symbol === det.dataset.liveDetail);
    if (r) det.innerHTML = detailTrack(r);
  }
}

setInterval(() => {
  const L = state.live;
  if (!L.feed) return;
  // Recompute on new data, and at least every 5 seconds (a minute closes even without a trade).
  if (!L.dirty && Date.now() - L.computedAt < 5000) return;
  computeLive();
  paintLive();
  if (Date.now() - L.savedAt > 20000) saveLive();
}, 1000);
setInterval(liveSync, 30000);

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
    if (act === "journal") return openJournal();
    if (act === "trainer") return Trainer.open();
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
      if (grid) grid.outerHTML = gridHtml(state.data?.rows || [], view);
    };
  }
}

/* ---------------- start ---------------- */
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && settings().token && !state.loading) load({ quiet: true });
  else liveSync();
});
setInterval(() => {
  const ny = nyNow();
  const inSession = !ny.weekend && ny.min >= OPEN_MIN && ny.min <= CLOSE_MIN + 30;
  if (inSession && document.visibilityState === "visible" && settings().token && !state.loading && !state.scan) {
    load({ quiet: true });
  }
}, 120000);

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
