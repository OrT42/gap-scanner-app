/* Practice mode: replay a real day of a stock that passed the scanner, candle by candle, with the name
 * and date hidden. You trade it (entry, stop, partial, exit) and get a review against Barak's rules and
 * against what the scanner's setups would have done. Scenarios come from training/ in the scanner repo
 * (built by scanner/training.py from the backtest data). Uses helpers from app.js and live.js. */
"use strict";

const Trainer = (() => {
  const OPEN = 570, CLOSE = 960, TICKS = 60;   // a tick is one second of market time
  const LS_HIST = "gs.training", LS_PLAYED = "gs.trainingPlayed", LS_PREFS = "gs.trainingPrefs";
  const SPEEDS = [1, 2, 4];   // ×1 is real time: a minute candle takes a minute
  let S = null;            // the session
  let index = null;        // training/index.json

  const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  const toMin = (t) => { const [h, m] = t.split(":").map(Number); return h * 60 + m; };
  const sgnOf = (side) => (side === "long" ? 1 : -1);
  const fmtR = (r) => (r == null || !isFinite(r) ? "—" : `${r >= 0 ? "+" : "−"}${Math.abs(r).toFixed(2)}R`);
  const fmtUsd = (v) => (v == null ? "—" : `${v >= 0 ? "+" : "−"}$${Math.abs(v).toFixed(0)}`);
  const prefs = () => Object.assign({ risk: 400, x: 1, stopMode: "close", autoMgmt: false, tf: 1, filter: "all" }, readJSON(LS_PREFS, {}));
  const savePrefs = (p) => writeJSON(LS_PREFS, { ...prefs(), ...p });

  /* ---------------- data ---------------- */
  async function pick(filter) {
    index ||= await gh("contents/training/index.json", true);
    const played = new Set(readJSON(LS_PLAYED, []));
    const ok = (x) => filter === "all" || (filter === "short" ? x.dir === "down" : filter === "long" ? x.dir === "up" : x.strong);
    let pool = index.filter((x) => ok(x) && !played.has(x.id));
    if (!pool.length) { pool = index.filter(ok); toast("עברת על כל התרחישים בקבוצה הזו, מתחילים סבב חדש"); writeJSON(LS_PLAYED, []); }
    const x = pool[Math.floor(Math.random() * pool.length)];
    return gh(`contents/training/${x.id}.json`, true);
  }

  /* ---------------- session ---------------- */
  function start(sc) {
    const p = prefs();
    const bars = sc.bars.map(([t, o, h, l, c, v]) => ({ m: toMin(t), o, h, l, c, v }));
    const spy = sc.spy.map(([t, o, h, l, c, v]) => ({ m: toMin(t), o, h, l, c, v }));
    S = { sc, bars, spy, up: sc.row.direction === "up", phase: "pre", i: -1, tick: TICKS - 1, playing: false, timer: null,
      x: SPEEDS.includes(p.x) ? p.x : 1, tf: p.tf, risk: p.risk, stopMode: p.stopMode, auto: p.autoMgmt,
      side: sc.row.direction === "up" ? "long" : "short", stopIn: "", targetIn: "", pos: null, trades: [], events: [] };
    render();
  }

  // The price path inside a candle: open, the far extreme first, then the other, then the close.
  // Spread over the minute's 60 seconds in proportion to the distance travelled, to move smoothly.
  const paths = new WeakMap();
  function path(b) {
    if (paths.has(b)) return paths.get(b);
    const w = b.c >= b.o ? [b.o, b.l, b.h, b.c] : [b.o, b.h, b.l, b.c];
    const legs = [0, 1, 2].map((k) => Math.abs(w[k + 1] - w[k])), total = legs.reduce((a, c) => a + c, 0);
    const out = [];
    for (let t = 0; t < TICKS; t++) {
      if (!total) { out.push(b.o); continue; }
      let d = (t / (TICKS - 1)) * total, k = 0;
      while (k < 2 && d > legs[k]) { d -= legs[k]; k++; }
      out.push(Math.round((w[k] + Math.sign(w[k + 1] - w[k]) * Math.min(d, legs[k])) * 10000) / 10000);
    }
    out[TICKS - 1] = b.c;
    paths.set(b, out);
    return out;
  }
  // The candle as it looks at the current tick (partial while it forms).
  function partial(i, tick) {
    const b = S.bars[i], p = path(b).slice(0, tick + 1);
    return { m: b.m, o: b.o, h: Math.max(...p), l: Math.min(...p), c: p[p.length - 1], v: Math.round(b.v * (tick + 1) / TICKS) };
  }
  const shown = () => (S.i < 0 ? [] : [...S.bars.slice(0, S.i), partial(S.i, S.tick)]);
  const price = () => (S.i < 0 ? S.sc.row.price : path(S.bars[S.i])[S.tick]);
  const nowMin = () => (S.i < 0 ? OPEN : S.bars[S.i].m);

  function step() {
    if (S.phase !== "live") return;
    if (S.tick < TICKS - 1) S.tick++;
    else {
      if (S.i >= 0) onClose(S.bars[S.i]);
      if (S.i + 1 >= S.bars.length || S.bars[S.i + 1].m >= CLOSE) return finish();
      S.i++; S.tick = 0;
    }
    onTick(price());
    if (!S.ff) paint();
  }
  function play(on) {
    S.playing = on;
    clearInterval(S.timer);
    if (on) S.timer = setInterval(step, 1000 / S.x);
    paint();
  }

  /* ---------------- orders ---------------- */
  const beyond = (side, px, lvl) => (side === "long" ? px <= lvl : px >= lvl);
  function log(kind, text) { S.events.push({ t: hhmm(nowMin()), kind, text }); }

  // Without a written stop the size and R are measured in a fixed unit: a quarter of the daily range.
  const unit = (px) => Math.max(0.01, S.sc.row.atr ? 0.25 * S.sc.row.atr : 0.01 * px);
  function enter() {
    const px = price(), side = S.side, stop = Number(S.stopIn) > 0 ? Number(S.stopIn) : null;
    if (stop != null && sgnOf(side) * (px - stop) <= 0) return toast(side === "long" ? "בלונג הסטופ מתחת למחיר" : "בשורט הסטופ מעל המחיר");
    const per = stop != null ? Math.abs(px - stop) : unit(px), shares = Math.max(1, Math.floor(S.risk / per));
    const target = Number(S.targetIn) > 0 ? Number(S.targetIn) : px + sgnOf(side) * per;
    S.pos = { side, shares, avg: px, stop, stop0: stop, target, initRisk: per * shares, initShares: shares, entryT: nowMin(),
      entryPx: px, fills: [{ t: hhmm(nowMin()), px, sh: shares, kind: "entry" }], exits: [], realized: 0, partialDone: false,
      mfe: 0, mae: 0, stopMoves: [] };
    log("entry", `${side === "long" ? "לונג" : "שורט"} ${shares} @ ${fmtPrice(px)} · סטופ ${stop != null ? fmtPrice(stop) : "בראש"} · יעד ${fmtPrice(target)}`);
    if (!S.playing) play(true);
    paint();
  }
  function add() {
    const p = S.pos, px = price();
    if (!p) return;
    if (beyond(p.side, px, p.avg)) return toast("ברק מוסיף רק לעסקה שמרוויחה");
    const sh = Math.max(1, Math.round(p.initShares / 2));
    p.avg = (p.avg * p.shares + px * sh) / (p.shares + sh);
    p.shares += sh;
    p.fills.push({ t: hhmm(nowMin()), px, sh, kind: "add" });
    log("add", `הוספה ${sh} @ ${fmtPrice(px)} · ממוצע ${fmtPrice(p.avg)}`);
    paint();
  }
  function exit(sh, px, why) {
    const p = S.pos;
    if (!p) return;
    sh = Math.min(sh, p.shares);
    const pnl = (px - p.avg) * sgnOf(p.side) * sh;
    p.realized += pnl;
    p.shares -= sh;
    p.exits.push({ t: hhmm(nowMin()), px, sh, why });
    log("exit", `${{ stop: "סטופ", target: "מימוש ביעד", manual: "יציאה ידנית", partial: "מימוש חלקי", close: "סגירת היום" }[why]} ${sh} @ ${fmtPrice(px)} (${fmtUsd(pnl)})`);
    if (p.shares <= 0) {
      S.trades.push({ ...p, R: p.realized / p.initRisk, exitT: nowMin() });
      S.pos = null;
    }
    if (!S.ff) paint();
  }
  function partialExit() {
    const p = S.pos;
    if (!p) return;
    exit(Math.max(1, Math.round(p.shares * 0.75)), price(), "partial");
    if (S.pos) { S.pos.partialDone = true; }
  }
  function moveStop(v, why) {
    const p = S.pos;
    if (!p || !(v > 0)) return;
    if (beyond(p.side, price(), v)) return toast("הסטופ הזה כבר מאחורי המחיר");
    p.stopMoves.push({ t: hhmm(nowMin()), from: p.stop, to: v, against: p.stop != null && sgnOf(p.side) * (v - p.stop) < 0 });
    p.stop = v;
    log("stop", `סטופ ל-${fmtPrice(v)}${why ? ` (${why})` : ""}`);
    if (!S.ff) paint();
  }

  function track(px) {
    const p = S.pos;
    if (!p) return;
    const r = (sgnOf(p.side) * (px - p.entryPx)) / (p.initRisk / p.initShares);
    p.mfe = Math.max(p.mfe, r); p.mae = Math.min(p.mae, r);
  }
  function onTick(px) {
    const p = S.pos;
    if (!p) return;
    track(px);
    if (p.stop != null && S.stopMode === "touch" && beyond(p.side, px, p.stop)) {
      const b = S.bars[S.i];
      const fill = S.tick === 0 && beyond(p.side, b.o, p.stop) ? b.o : p.stop;   // a gap through the stop fills at the open
      return exit(p.shares, fill, "stop");
    }
    if (S.auto && !p.partialDone && (p.side === "long" ? px >= p.target : px <= p.target)) {
      exit(Math.max(1, Math.round(p.shares * 0.75)), p.target, "target");
      if (S.pos) { S.pos.partialDone = true; moveStop(S.pos.entryPx, "ניהול לפי ברק: היתרה בנקודת הכניסה"); }
    }
  }
  function onClose(b) {
    const p = S.pos;
    if (p && p.stop != null && S.stopMode === "close" && beyond(p.side, b.c, p.stop)) exit(p.shares, b.c, "stop");
  }
  function finish() {
    play(false);
    if (S.pos) exit(S.pos.shares, S.bars[Math.min(S.i, S.bars.length - 1)].c, "close");
    S.phase = "review";
    save();
    render();
  }
  function fastForward() {
    play(false);
    // To the close, still honouring stops and targets on the way.
    S.ff = true;
    while (S.phase === "live") step();
  }

  /* ---------------- review ---------------- */
  const tcfg = () => Object.assign({ setup_minutes: 30, no_entry_minutes: 5, target_r: 1, partial_pct: 75, round_stops: true,
    round_stop_reach: 0.25, go_stop_atr: 0.1, go_strong_gap_pct: 10 }, state.data?.config?.tracking || {});
  function systemR(su) {
    if (!su || su.entry == null) return null;
    const sg = S.up ? 1 : -1, risk = Math.abs(su.entry - su.stop), last = S.bars[S.bars.length - 1].c;
    if (su.state === "stopped") return (sg * (su.exit - su.entry)) / risk;
    if (su.state === "target") return 0.75 + 0.25 * (su.rest_out_at ? 0 : (sg * (last - su.entry)) / risk);
    return (sg * (last - su.entry)) / risk;
  }
  function system() {
    const q = Live.trackQuote(S.bars, { ...S.sc.row, symbol: S.sc.symbol }, CLOSE, tcfg());
    return { go: q?.go, setup: q?.setup, goR: systemR(q?.go), setupR: systemR(q?.setup) };
  }
  function spyAt(m, up) { return Live.marketAt(S.spy.filter((b) => b.m < CLOSE), hhmm(m), up); }

  // Barak's checklist for one trade, as [ok | warn | info, text].
  function checklist(t) {
    const out = [], up = t.side === "long", withGap = up === S.up, m = t.entryT;
    const first = S.bars[0], goCandle = S.up ? first.c > first.o : first.c < first.o;
    out.push(withGap ? ["ok", "בכיוון הגאפ"] : ["warn", "נגד כיוון הגאפ: ברק סוחר עם הגאפ, לא נגדו"]);
    if (m >= OPEN + 5) out.push(["ok", `כניסה ב-${hhmm(m)}, אחרי 5 הדקות הראשונות`]);
    else if (m === OPEN + 1 && goCandle && withGap) out.push(["ok", "כניסת גאפ אנד גו אחרי הנר הראשון (סרטון 8)"]);
    else out.push(["warn", `כניסה ב-${hhmm(m)}: ברק לא נכנס ב-5 הדקות הראשונות, חוץ מגאפ אנד גו אחרי נר ראשון בכיוון הגאפ`]);
    const spy = spyAt(m, up);
    if (spy?.aligned === false) out.push(["warn", `SPY בנר 5 דקות ${spy.candle === "green" ? "ירוק" : "אדום"} נגדך בכניסה`]);
    else if (spy?.aligned) out.push(["ok", "נר 5 הדקות של SPY תמך בכיוון"]);
    const per = t.initRisk / t.initShares, atr = S.sc.row.atr;
    if (t.stop0 == null) {
      out.push(["info", `נכנסת בלי סטופ כתוב (סטופ בראש). הכמות וה-R נמדדו לפי יחידה של ${fmtPrice(per)} למניה (0.25 ATR)`]);
      if (t.mae <= -1.5) out.push(["warn", `בלי סטופ קבוע העסקה הגיעה עד ${fmtR(t.mae)} נגדך. ברק יוצא ברגע שהרמה שבראש נשברת בסגירת נר`]);
    } else if (atr) {
      const k = per / atr, far = k > 0.6, tight = k < 0.1;
      out.push([far || tight ? "warn" : "info", `סטופ במרחק ${fmtPrice(per)} = ${k.toFixed(2)} ATR (${((per / t.entryPx) * 100).toFixed(1)}% מהמחיר)${far ? ": רחוק מאוד, היעד 1:1 יהיה קשה להשגה" : tight ? ": צמוד מאוד, הרעש של נר אחד יוציא אותך. ברק שם סטופ מעבר לרמה הגיונית (קצה התנועה הנגדית, גבוה/נמוך אחרון)" : ""}`]);
    }
    const stopExit = t.exits.find((e) => e.why === "stop");
    if (stopExit && t.R < -1.3) out.push(["warn", `יציאה בסטופ עלתה ${fmtR(t.R)}, יותר מהסיכון שתכננת: נר נסגר רחוק מעבר לסטופ. בסטופ צמוד, סטופ קשיח חוסך את זה`]);
    const whole = t.stop0 == null ? null : up ? Math.floor(t.stop0) : Math.ceil(t.stop0);
    if (whole != null && Math.abs(whole - t.stop0) < 0.25 * per && (up ? t.stop0 > whole : t.stop0 < whole)) out.push(["warn", `הסטופ ${fmtPrice(t.stop0)} ממש לפני מספר עגול (${whole}): ברק שם מעבר לו (סרטון 8)`]);
    const rr = Math.abs(t.target - t.entryPx) / per;
    if (t.stop0 != null && rr < 0.95) out.push(["warn", `יעד ביחס 1:${rr.toFixed(1)}: ברק לא יורד מ-1:1`]);
    const against = t.stopMoves.filter((x) => x.against);
    if (against.length) out.push(["warn", `הזזת את הסטופ נגדך ${against.length === 1 ? "פעם אחת" : `${against.length} פעמים`}: זה הופך הפסד קטן לגדול`]);
    const stopped = t.exits.some((e) => e.why === "stop");
    const panic = t.stop0 != null && !stopped && t.R < -0.1 && t.mae > -0.95;
    if (panic) out.push(["info", `יצאת בהפסד לפני הסטופ (${fmtR(t.R)}). לפעמים נכון, אבל אם זה מפחד ולא מסיבה, זה שוחק את היחס`]);
    if (t.mfe >= 1 && !t.exits.some((e) => e.why === "target" || e.why === "partial")) out.push(["warn", `העסקה הגיעה ל-${fmtR(t.mfe)} לטובתך ולא מימשת: ברק מממש 75% ב-1:1`]);
    if (t.mfe >= 1 && t.R <= 0) out.push(["warn", "עסקה שהייתה ב-1R ברווח נגמרה בהפסד או באפס"]);
    const after = afterExit(t);
    if (after != null && after > 1) out.push(["info", `אחרי היציאה המחיר המשיך עוד ${fmtR(after)} בכיוון שלך עד הסגירה`]);
    return out;
  }
  // Best further move in the trade's direction after the last exit, in R of the first entry.
  function afterExit(t) {
    const per = t.initRisk / t.initShares, last = t.exits[t.exits.length - 1];
    if (!last || last.why === "close") return null;
    const rest = S.bars.filter((b) => b.m > toMin(last.t));
    if (!rest.length) return null;
    const best = t.side === "long" ? Math.max(...rest.map((b) => b.h)) : Math.min(...rest.map((b) => b.l));
    return (sgnOf(t.side) * (best - last.px)) / per;
  }

  function save() {
    const sys = system();
    const hist = readJSON(LS_HIST, []);
    hist.push({ id: S.sc.id, at: Date.now(), symbol: S.sc.symbol, date: S.sc.date,
      trades: S.trades.map((t) => ({ side: t.side, R: t.R, pnl: t.realized })), goR: sys.goR, setupR: sys.setupR });
    writeJSON(LS_HIST, hist.slice(-500));
    const played = readJSON(LS_PLAYED, []);
    if (!played.includes(S.sc.id)) writeJSON(LS_PLAYED, [...played, S.sc.id]);
  }
  function histSummary() {
    const hist = readJSON(LS_HIST, []), trades = hist.flatMap((h) => h.trades);
    if (!hist.length) return "";
    const avg = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
    const sysGo = hist.map((h) => h.goR).filter((x) => x != null), sysSu = hist.map((h) => h.setupR).filter((x) => x != null);
    const wins = trades.filter((t) => t.R > 0).length;
    return `<div class="t-hist">
      <div><b>${hist.length}</b><span>תרחישים</span></div>
      <div><b>${trades.length}</b><span>עסקאות שלך</span></div>
      <div><b>${trades.length ? Math.round((wins / trades.length) * 100) + "%" : "—"}</b><span>הצלחה</span></div>
      <div><b class="${avg(trades.map((t) => t.R)) >= 0 ? "up" : "down"}">${fmtR(avg(trades.map((t) => t.R)))}</b><span>ממוצע שלך</span></div>
      <div><b>${fmtR(avg(sysGo))}</b><span>🚀 המערכת</span></div>
      <div><b>${fmtR(avg(sysSu))}</b><span>🎯 המערכת</span></div>
    </div>`;
  }

  function copyText(sys) {
    const r = S.sc.row;
    const lines = [
      `תרחיש אימון #${S.sc.id}: ${S.sc.symbol}, ${S.sc.date}`,
      `פער ${fmtPct(r.gap_pct)} · נפח יחסי ${r.rvol?.toFixed(1)}x · מגמה ${TREND_HE[r.trend] || r.trend} · SPY טרום ${fmtPct(S.sc.market?.gap_pct)}${r.earnings ? " · דוח" : ""}`,
      ...S.events.map((e) => `${e.t} ${e.text}`),
      ...S.trades.map((t, i) => `עסקה ${i + 1}: ${fmtR(t.R)} (${fmtUsd(t.realized)}), MFE ${fmtR(t.mfe)}, MAE ${fmtR(t.mae)}\n  ` +
        checklist(t).map(([k, s]) => `${k === "ok" ? "✓" : k === "warn" ? "⚠" : "·"} ${s}`).join("\n  ")),
      `המערכת: 🚀 ${sys.go?.entry != null ? `${sys.go.time} @ ${fmtPrice(sys.go.entry)} סטופ ${fmtPrice(sys.go.stop)} → ${fmtR(sys.goR)}` : "אין"} · 🎯 ${sys.setup?.entry != null ? `${sys.setup.time} @ ${fmtPrice(sys.setup.entry)} סטופ ${fmtPrice(sys.setup.stop)} → ${fmtR(sys.setupR)}` : "אין"}`,
    ];
    return lines.join("\n");
  }

  /* ---------------- chart ---------------- */
  function agg(bars, n) {
    if (n === 1) return bars;
    const out = [];
    for (const b of bars) {
      const k = b.m - ((b.m - OPEN) % n), c = out[out.length - 1];
      if (c && c.m === k) { c.h = Math.max(c.h, b.h); c.l = Math.min(c.l, b.l); c.c = b.c; c.v += b.v; }
      else out.push({ ...b, m: k });
    }
    return out;
  }
  function chart(el, bars, { lines = [], marks = [], height = 300, window = 80, volume = true, labels = true } = {}) {
    const W = Math.max(280, el.clientWidth || 600), H = height, padR = labels ? 58 : 6, volH = volume ? 46 : 0;
    const vis = bars.slice(-window);
    if (!vis.length) { el.innerHTML = ""; return; }
    const ps = vis.flatMap((b) => [b.h, b.l]).concat(lines.filter((l) => l.keep).map((l) => l.v));
    let lo = Math.min(...ps), hi = Math.max(...ps);
    const pad = (hi - lo) * 0.06 || lo * 0.002 || 0.01; lo -= pad; hi += pad;
    const cw = (W - padR) / Math.max(window, vis.length), bw = Math.max(1, cw * 0.66);
    const y = (v) => 8 + (H - volH - 16) * (1 - (v - lo) / (hi - lo));
    const x = (i) => i * cw + cw / 2;
    const vmax = Math.max(...vis.map((b) => b.v)) || 1;
    let s = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" class="t-svg">`;
    const step = (hi - lo) / 5;
    for (let k = 1; k < 5; k++) {
      const v = lo + step * k;
      s += `<line x1="0" x2="${W - padR}" y1="${y(v)}" y2="${y(v)}" class="t-grid"/>${labels ? `<text x="${W - padR + 4}" y="${y(v) + 4}" class="t-ax">${v.toFixed(2)}</text>` : ""}`;
    }
    // names and prices go on top of the candles, and prices that would touch are pushed apart
    let over = "";
    const shown = lines.filter((l) => l.v != null && l.v >= lo && l.v <= hi).map((l) => ({ ...l, ly: y(l.v) })).sort((a, b) => a.ly - b.ly);
    for (let k = 1; k < shown.length; k++) shown[k].ly = Math.max(shown[k].ly, shown[k - 1].ly + 11);
    for (const l of shown) {
      s += `<line x1="0" x2="${W - padR}" y1="${y(l.v)}" y2="${y(l.v)}" class="t-line ${l.cls}"/>`;
      if (labels) over += `<text x="${W - padR + 4}" y="${l.ly + 4}" class="t-lbl ${l.cls}">${l.v.toFixed(2)}</text><text x="4" y="${y(l.v) - 3}" class="t-name ${l.cls}">${l.name}</text>`;
    }
    vis.forEach((b, i) => {
      const cls = b.c >= b.o ? "t-up" : "t-down", cx = x(i);
      s += `<line x1="${cx}" x2="${cx}" y1="${y(b.h)}" y2="${y(b.l)}" class="${cls}"/>`;
      s += `<rect x="${cx - bw / 2}" y="${Math.min(y(b.o), y(b.c))}" width="${bw}" height="${Math.max(1, Math.abs(y(b.o) - y(b.c)))}" class="${cls}"/>`;
      if (volume) { const vh = (b.v / vmax) * (volH - 6); s += `<rect x="${cx - bw / 2}" y="${H - vh}" width="${bw}" height="${vh}" class="t-vol ${cls}"/>`; }
      if (b.m % 15 === 0 && labels) s += `<text x="${cx < 14 ? 1 : cx}" y="${H - volH - 1}" class="t-time"${cx < 14 ? ' style="text-anchor:start"' : ""}>${hhmm(b.m)}</text>`;
    });
    for (const mk of marks) {
      let i = -1;
      for (let k = 0; k < vis.length; k++) if (vis[k].m <= mk.m) i = k;
      if (mk.m < vis[0].m || i < 0) continue;
      s += `<circle cx="${x(i)}" cy="${y(mk.px)}" r="5" class="t-mark ${mk.cls}"/>`;
    }
    el.innerHTML = s + over + "</svg>";
  }

  /* ---------------- views ---------------- */
  const root = () => document.getElementById("trainer-root");
  function factsHtml() {
    const r = S.sc.row, m = S.sc.market || {};
    const spyDir = m.gap_pct == null ? "" : Math.abs(m.gap_pct) < 0.2 ? "שטוח" : m.gap_pct > 0 ? "עולה" : "יורד";
    return `<div class="kv t-facts">
      <div><div class="l">פער טרום-מסחר</div><div class="v ltr num ${r.direction}">${fmtPct(r.gap_pct)}</div></div>
      <div><div class="l">מחיר טרום · סגירה</div><div class="v ltr num">${fmtPrice(r.price)} · ${fmtPrice(r.prev_close)}</div></div>
      <div><div class="l">נפח יחסי · טרום</div><div class="v ltr num">${r.rvol?.toFixed(1)}x · ${fmtVol(r.pm_volume)}</div></div>
      <div><div class="l">טווח טרום-מסחר</div><div class="v ltr num">${fmtPrice(r.pm_low)}–${fmtPrice(r.pm_high)}</div></div>
      <div><div class="l">מגמה · נפח ממוצע</div><div class="v">${TREND_HE[r.trend] || "—"} · <span class="ltr num">${fmtVol(r.avg_volume)}</span></div></div>
      <div><div class="l">SPY טרום-מסחר</div><div class="v"><span class="ltr num">${fmtPct(m.gap_pct)}</span> ${spyDir}</div></div>
      <div><div class="l">אתמול</div><div class="v ltr num">${fmtPct(r.prev_change_pct)}${r.second_gap ? " ⚠ גאפ שני" : ""}</div></div>
      <div><div class="l">ATR יומי</div><div class="v ltr num">${fmtPrice(r.atr)}</div></div>
      <div><div class="l">שיא/שפל שנתי</div><div class="v ltr num">${fmtPct(r.from_extreme_pct)}${r.near_extreme ? " ⚠" : ""}</div></div>
    </div>
    ${r.news?.length ? `<div class="t-news">${r.news.slice(0, 3).map((h) => `<div>📰 <span dir="auto">${esc(h)}</span></div>`).join("")}</div>` : `<p class="muted small">אין חדשות ב-24 השעות האחרונות.</p>`}`;
  }

  function render() {
    const el = root();
    if (!S) { el.innerHTML = ""; return; }
    document.body.style.overflow = "hidden";
    const head = `<header class="t-head"><b>🎓 אימון</b><span class="muted">תרחיש #${esc(S.sc.id)}${S.phase === "review" ? ` · <span class="ltr">${esc(S.sc.symbol)}</span> · ${esc(S.sc.date)}` : " · מניה ותאריך מוסתרים"}</span>
      <span class="t-clock ltr num" data-t="clock"></span><button class="icon-btn" data-t="close" aria-label="סגירה"><span>✕</span></button></header>`;
    if (S.phase === "pre") {
      el.innerHTML = `<div class="t-wrap">${head}<div class="t-body t-pre">
        <h3>${S.up ? "▲ גאפ למעלה" : "▼ גאפ למטה"}: מה שהסורק ראה ב-09:15</h3>${factsHtml()}
        <div class="panel" style="margin:0"><b>לפני הפתיחה, תחשוב כמו ברק:</b>
          <ul class="small"><li>האם זו מניה שהיית סוחר בה? עם השוק? גאפ שני? דוח?</li><li>באיזה כיוון, ומה צריך לקרות בנרות כדי שתיכנס?</li><li>איפה הסטופ ההגיוני, ומה היעד ב-1:1?</li></ul>
          <div class="row t-prefs">
            <label>סיכון לעסקה $<input type="number" data-t="risk" value="${S.risk}" min="10" step="10" inputmode="numeric"></label>
            <label>סטופ <select data-t="stopmode"><option value="close" ${S.stopMode === "close" ? "selected" : ""}>מנטלי: סגירת נר (סרטון 6)</option><option value="touch" ${S.stopMode === "touch" ? "selected" : ""}>קשיח: נגיעה</option></select></label>
            <label class="check" style="margin:0"><input type="checkbox" data-t="auto" ${S.auto ? "checked" : ""}> ניהול אוטומטי: מימוש 75% ביעד והזזת היתרה לכניסה (כבוי: אתה מבצע הכל)</label>
          </div>
        </div>
        <div class="row"><button class="btn primary" data-t="go">▶ פתיחת המסחר (09:30)</button><button class="btn" data-t="new">תרחיש אחר</button></div>
        ${histSummary()}
      </div></div>`;
      return;
    }
    if (S.phase === "review") return renderReview(head);
    el.innerHTML = `<div class="t-wrap">${head}<div class="t-body t-live">
      <div class="t-top"><div data-t="quote" class="t-quote"></div>
        <div class="t-tf"><button class="badge" data-t="tf" data-v="1">1 דק׳</button><button class="badge" data-t="tf" data-v="5">5 דק׳</button></div></div>
      <div class="t-chart" data-t="chart"></div>
      <div class="t-spy"><span class="muted small" data-t="spyq"></span><div data-t="spy"></div></div>
      <div class="t-ctl">
        <button class="btn" data-t="play"></button>
        <button class="btn" data-t="step" title="נר אחד">⏭ נר</button>
        <span class="t-speed">${SPEEDS.map((v) => `<button class="badge" dir="ltr" data-t="x" data-v="${v}">×${v}</button>`).join("")}</span>
        <button class="btn" data-t="ff">⏩ עד הסגירה</button>
      </div>
      <div class="t-order" data-t="order"></div>
      <div class="t-log" data-t="log"></div>
    </div></div>`;
    paint();
  }

  function paint() {
    const el = root();
    if (!S || S.phase !== "live" || !el.querySelector(".t-live")) return;
    const q = (k) => el.querySelector(`[data-t="${k}"]`);
    const sh = shown(), px = price(), r = S.sc.row, op = S.bars[0].o;
    const sec = S.i < 0 ? 0 : S.tick;
    q("clock").textContent = `${hhmm(nowMin())}:${String(sec).padStart(2, "0")}`;
    const chg = ((px - op) / op) * 100, chgC = ((px - r.prev_close) / r.prev_close) * 100;
    q("quote").innerHTML = `<span class="t-px ltr num">${fmtPrice(px)}</span>
      <span class="ltr num ${chg >= 0 ? "up" : "down"}">${fmtPct(chg)}</span> <span class="muted small">מהפתיחה</span>
      <span class="ltr num muted small">${fmtPct(chgC)} מהסגירה</span>`;
    el.querySelectorAll('[data-t="tf"]').forEach((b) => b.classList.toggle("on", Number(b.dataset.v) === S.tf));
    el.querySelectorAll('[data-t="x"]').forEach((b) => b.classList.toggle("on", Number(b.dataset.v) === S.x));
    const p = S.pos;
    const lines = [
      { v: r.prev_close, name: "סגירה קודמת", cls: "prev" }, { v: op, name: "פתיחה", cls: "open" },
      { v: r.pm_high, name: "גבוה טרום", cls: "pm" }, { v: r.pm_low, name: "נמוך טרום", cls: "pm" },
    ];
    if (p) lines.push({ v: p.avg, name: "כניסה", cls: "entry", keep: true }, ...(p.stop != null ? [{ v: p.stop, name: "סטופ", cls: "stop", keep: true }] : []), { v: p.target, name: "יעד", cls: "target", keep: true });
    else if (Number(S.stopIn) > 0) lines.push({ v: Number(S.stopIn), name: "סטופ מתוכנן", cls: "stop", keep: true });
    const marks = S.trades.concat(p ? [p] : []).flatMap((t) => [...t.fills.map((f) => ({ m: toMin(f.t), px: f.px, cls: "in" })), ...t.exits.map((e) => ({ m: toMin(e.t), px: e.px, cls: "out" }))]);
    const win = Math.max(30, Math.min(78, Math.floor((q("chart").clientWidth || 600) / 9)));   // ~9px a candle
    chart(q("chart"), agg(sh, S.tf), { lines, marks, height: Math.min(360, Math.max(240, innerHeight * 0.42)), window: win });
    const spyBars = S.spy.filter((b) => b.m <= nowMin()), spy5 = agg(spyBars, 5), last5 = spy5[spy5.length - 1];
    q("spyq").innerHTML = last5 ? `SPY 5 דק׳ · נר אחרון ${last5.c > last5.o ? "🟢 ירוק" : last5.c < last5.o ? "🔴 אדום" : "⚪"} · <span class="ltr num">${fmtPct(((last5.c - spy5[0].o) / spy5[0].o) * 100)}</span> מהפתיחה` : "SPY";
    chart(q("spy"), spy5, { height: 70, window: 78, volume: false, labels: false });
    q("play").textContent = S.playing ? "⏸ עצור" : "▶ המשך";
    const ae = document.activeElement;   // don't rebuild under a field being typed in
    if (!(q("order").contains(ae) && ae.matches("input"))) q("order").innerHTML = orderHtml(px);
    q("log").innerHTML = S.events.slice(-6).reverse().map((e) => `<div><span class="ltr num muted">${e.t}</span> ${esc(e.text)}</div>`).join("");
  }

  function orderHtml(px) {
    const p = S.pos;
    if (p) {
      const per = p.initRisk / p.initShares, open = (px - p.avg) * sgnOf(p.side) * p.shares;
      const r = (p.realized + open) / p.initRisk;
      return `<div class="t-pos ${r >= 0 ? "good" : "bad"}">
        <div><b>${p.side === "long" ? "לונג" : "שורט"} ${p.shares}</b> @ <span class="ltr num">${fmtPrice(p.avg)}</span>
          · סטופ ${p.stop != null ? `<span class="ltr num">${fmtPrice(p.stop)}</span>` : "בראש"} · יעד <span class="ltr num">${fmtPrice(p.target)}</span>
          · <b class="ltr num ${r >= 0 ? "up" : "down"}">${fmtR(r)} ${fmtUsd(p.realized + open)}</b></div>
        <div class="row">
          <button class="btn" data-t="part">ממש 75%</button>
          <button class="btn" data-t="be">סטופ לכניסה</button>
          <button class="btn" data-t="add" title="ברק מוסיף כשהעסקה מקבלת אישור (סרטון 9)">➕ הוסף חצי</button>
          <button class="btn danger" data-t="out">צא מהכל</button>
          <label class="t-stopedit">סטופ <input type="number" step="0.01" data-t="stopedit" value="${p.stop != null ? p.stop.toFixed(2) : ""}" placeholder="בראש" inputmode="decimal"><button class="btn" data-t="stopset">עדכן</button></label>
        </div>
        <div class="muted small">${p.stop0 == null ? `יחידת R: ${fmtPrice(per)} למניה (0.25 ATR) · ${fmtUsd(p.initRisk).replace("+", "")} · הסטופ בראש שלך, יוצאים בכפתור` : `סיכון התחלתי ${fmtUsd(p.initRisk).replace("+", "")} (${fmtPrice(per)} למניה) · ${S.stopMode === "close" ? "סטופ מנטלי: יוצא רק בסגירת נר מעבר לו" : "סטופ קשיח"}`}</div>
      </div>`;
    }
    const sh = shown(), prev = sh.length > 1 ? sh[sh.length - 2] : sh[sh.length - 1];
    const dayH = sh.length ? Math.max(...sh.map((b) => b.h)) : null, dayL = sh.length ? Math.min(...sh.map((b) => b.l)) : null;
    const long = S.side === "long", stop = Number(S.stopIn);
    const per = stop > 0 ? Math.abs(px - stop) : unit(px), valid = !(stop > 0) || sgnOf(S.side) * (px - stop) > 0;
    const sugg = (v) => (v == null ? "" : v.toFixed(2));
    return `<div class="t-new">
      <div class="row t-side"><button class="btn ${!long ? "primary" : ""}" data-t="side" data-v="short">▼ שורט</button><button class="btn ${long ? "primary" : ""}" data-t="side" data-v="long">▲ לונג</button></div>
      <div class="row t-stoprow">
        <label>סטופ <input type="number" step="0.01" data-t="stopin" value="${esc(S.stopIn)}" inputmode="decimal" placeholder="בראש"></label>
        ${prev ? `<button class="badge" data-t="sugg" data-v="${sugg(long ? prev.l - 0.01 : prev.h + 0.01)}">מעבר לנר הקודם</button>` : ""}
        ${dayH != null ? `<button class="badge" data-t="sugg" data-v="${sugg(long ? dayL - 0.01 : dayH + 0.01)}">מעבר ל${long ? "נמוך" : "גבוה"} היום</button>` : ""}
        <label>יעד <input type="number" step="0.01" data-t="targetin" value="${esc(S.targetIn)}" inputmode="decimal" placeholder="1:1"></label>
      </div>
      <div class="row"><button class="btn primary" data-t="enter" ${S.i < 0 ? "disabled" : ""}>${long ? "▲ קנה" : "▼ מכור בשורט"} במחיר השוק</button>
        <span class="muted small">${valid ? `${Math.max(1, Math.floor(S.risk / per))} מניות (שווי $${Math.round(Math.max(1, Math.floor(S.risk / per)) * px).toLocaleString("en-US")}) · ${stop > 0 ? `סיכון $${S.risk}` : `בלי סטופ: יחידה ${fmtPrice(per)} (0.25 ATR)`} · יעד 1:1 ${fmtPrice(px + sgnOf(S.side) * per)}` : "⚠ הסטופ בצד הלא נכון"}</span></div>
    </div>`;
  }

  function renderReview(head) {
    const sys = system(), el = root();
    const all = S.trades, tot = all.reduce((a, t) => a + t.realized, 0), totR = all.reduce((a, t) => a + t.R, 0);
    const suLine = (su, r, name) => su?.entry != null
      ? `<div>${name}: <span class="ltr num">${esc(su.time)} @ ${fmtPrice(su.entry)}</span> · סטופ <span class="ltr num">${fmtPrice(su.stop)}</span> · ${su.state === "target" ? "🏁 יעד" : su.state === "stopped" ? "🛑 סטופ" : "פתוחה בסגירה"} · <b class="ltr num ${r >= 0 ? "up" : "down"}">${fmtR(r)}</b></div>`
      : `<div>${name}: <span class="muted">${su?.state === "none" ? "לא נתן כניסה" : su?.state === "straight" ? "רצה ישר, בלי כניסה" : "לא נתן כניסה"}</span></div>`;
    el.innerHTML = `<div class="t-wrap">${head}<div class="t-body t-review">
      <h3>${esc(S.sc.symbol)} · ${esc(S.sc.name || "")} · ${esc(S.sc.date)}</h3>
      <div class="t-chart" data-t="full"></div>
      <div class="t-sum">
        <div><b class="ltr num ${totR >= 0 ? "up" : "down"}">${all.length ? fmtR(totR) : "—"}</b><span>התוצאה שלך</span></div>
        <div><b class="ltr num ${tot >= 0 ? "up" : "down"}">${all.length ? fmtUsd(tot) : "—"}</b><span>בדולרים</span></div>
        <div><b class="ltr num">${fmtR(sys.goR)}</b><span>🚀 המערכת</span></div>
        <div><b class="ltr num">${fmtR(sys.setupR)}</b><span>🎯 המערכת</span></div>
      </div>
      ${all.length ? all.map((t, i) => `<div class="panel" style="margin:0">
        <b>עסקה ${i + 1}: ${t.side === "long" ? "לונג" : "שורט"} · <span class="ltr num ${t.R >= 0 ? "up" : "down"}">${fmtR(t.R)} ${fmtUsd(t.realized)}</span></b>
        <div class="muted small">כניסה <span class="ltr num">${hhmm(t.entryT)} @ ${fmtPrice(t.entryPx)}</span> · הכי טוב בעסקה <span class="ltr num">${fmtR(t.mfe)}</span> · הכי גרוע <span class="ltr num">${fmtR(t.mae)}</span></div>
        <ul class="t-check">${checklist(t).map(([k, s]) => `<li class="${k}">${k === "ok" ? "✓" : k === "warn" ? "⚠" : "·"} ${esc(s)}</li>`).join("")}</ul>
      </div>`).join("") : `<div class="panel" style="margin:0"><b>לא נכנסת לעסקה.</b> <span class="muted">לפעמים זו ההחלטה הנכונה. תסתכל בגרף אם היה סטאפ שפספסת.</span></div>`}
      <div class="panel" style="margin:0"><b>מה המערכת הייתה עושה</b>${suLine(sys.go, sys.goR, "🚀 גאפ אנד גו")}${suLine(sys.setup, sys.setupR, "🎯 אחרי תנועה נגדית")}</div>
      <div class="panel" style="margin:0"><b>מה הסורק ראה בבוקר</b>${factsHtml()}</div>
      ${histSummary()}
      <div class="row"><button class="btn primary" data-t="new">תרחיש חדש</button><button class="btn" data-t="copy">📋 העתק לניתוח עם Claude</button>
        <select data-t="filter">${[["all", "כל התרחישים"], ["short", "רק שורט"], ["long", "רק לונג"], ["strong", "רק 💪 פער 10%+ על דוח"]].map(([v, n]) => `<option value="${v}" ${prefs().filter === v ? "selected" : ""}>${n}</option>`).join("")}</select></div>
    </div></div>`;
    const marks = S.trades.flatMap((t) => [...t.fills.map((f) => ({ m: toMin(f.t), px: f.px, cls: "in" })), ...t.exits.map((e) => ({ m: toMin(e.t), px: e.px, cls: "out" }))]);
    for (const su of [sys.go, sys.setup]) if (su?.entry != null) marks.push({ m: toMin(su.time), px: su.entry, cls: "sys" });
    const lines = [{ v: S.sc.row.prev_close, name: "סגירה קודמת", cls: "prev" }, { v: S.bars[0].o, name: "פתיחה", cls: "open" }];
    chart(el.querySelector('[data-t="full"]'), agg(S.bars, 5), { lines, marks, height: 300, window: 78 });
  }

  /* ---------------- events ---------------- */
  async function open() {
    const el = root();
    el.innerHTML = `<div class="t-wrap"><header class="t-head"><b>🎓 אימון</b><span class="muted">טוען תרחיש…</span><span></span><button class="icon-btn" data-t="close"><span>✕</span></button></header></div>`;
    document.body.style.overflow = "hidden";
    try { start(await pick(prefs().filter)); }
    catch (e) { el.querySelector(".muted").textContent = e.status === 404 ? "אין עדיין תרחישי אימון בריפו" : "שגיאה בטעינת התרחיש. בדוק חיבור ונסה שוב."; }
  }
  function close() {
    if (S) clearInterval(S.timer);
    S = null;
    root().innerHTML = "";
    document.body.style.overflow = "";
  }

  document.addEventListener("click", (e) => {
    const t = e.target.closest("#trainer-root [data-t]");
    if (!t) return;
    const k = t.dataset.t;
    if (k === "close") return close();
    if (!S && k !== "new") return;
    if (k === "go") { S.phase = "live"; render(); play(true); return; }
    if (k === "new") { if (S) clearInterval(S.timer); return open(); }
    if (k === "play") return play(!S.playing);
    if (k === "step") { play(false); for (let n = 0; n < TICKS; n++) step(); return; }
    if (k === "ff") return fastForward();
    if (k === "x") { S.x = Number(t.dataset.v); savePrefs({ x: S.x }); if (S.playing) play(true); else paint(); return; }
    if (k === "tf") { S.tf = Number(t.dataset.v); savePrefs({ tf: S.tf }); return paint(); }
    if (k === "side") { S.side = t.dataset.v; S.stopIn = ""; return paint(); }
    if (k === "sugg") { S.stopIn = t.dataset.v; return paint(); }
    if (k === "enter") return enter();
    if (k === "part") return partialExit();
    if (k === "be") return S.pos && moveStop(S.pos.entryPx, "נקודת הכניסה");
    if (k === "add") return add();
    if (k === "out") return S.pos && exit(S.pos.shares, price(), "manual");
    if (k === "stopset") return moveStop(Number(root().querySelector('[data-t="stopedit"]').value));
    if (k === "copy") {
      const txt = copyText(system());
      navigator.clipboard?.writeText(txt).then(() => toast("הועתק. הדבק בצ׳אט עם Claude ונעבור על זה ביחד"), () => prompt("העתק:", txt));
    }
  });
  document.addEventListener("input", (e) => {
    const t = e.target.closest("#trainer-root [data-t]");
    if (!t || !S) return;
    const k = t.dataset.t;
    if (k === "stopin") { S.stopIn = t.value; const o = root().querySelector('[data-t="order"]'); const pos = t.selectionStart; o.innerHTML = orderHtml(price()); const n = o.querySelector('[data-t="stopin"]'); n.focus(); n.setSelectionRange(pos, pos); }
    if (k === "targetin") S.targetIn = t.value;
  });
  document.addEventListener("change", (e) => {
    const t = e.target.closest("#trainer-root [data-t]");
    if (!t) return;
    const k = t.dataset.t;
    if (k === "filter") savePrefs({ filter: t.value });
    if (!S) return;

    if (k === "risk") { S.risk = Math.max(10, Number(t.value) || 400); savePrefs({ risk: S.risk }); }
    if (k === "stopmode") { S.stopMode = t.value; savePrefs({ stopMode: S.stopMode }); }
    if (k === "auto") { S.auto = t.checked; savePrefs({ autoMgmt: S.auto }); }
  });
  document.addEventListener("keydown", (e) => {
    if (!S || S.phase !== "live" || e.target.closest("input, select, textarea")) return;
    if (e.key === " ") { e.preventDefault(); play(!S.playing); }
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") { play(false); for (let n = 0; n < TICKS; n++) step(); }
  });
  addEventListener("resize", () => { if (S?.phase === "live") paint(); });

  return { open, close, _state: () => S, _step: step };
})();
