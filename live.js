/* Live mode: real-time IEX prices from Alpaca's WebSocket, and Barak's Gap & Go logic in the browser.
 * The trade logic mirrors scanner/track.py in the Gap-Scanner repo, so live and delayed results agree.
 * A bar here is {m, o, h, l, c, v} where m is the New York minute of the day (09:30 = 570). */
"use strict";

const Live = (() => {
  const PRE = 4 * 60, OPEN = 9 * 60 + 30, CLOSE = 16 * 60;
  const URL_IEX = "wss://stream.data.alpaca.markets/v2/iex";

  const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  const toMin = (s) => { const [h, mm] = String(s).split(":").map(Number); return h * 60 + mm; };
  const pct = (a, b) => ((b - a) / a) * 100;
  const rnd = (v, n = 2) => Math.round(v * 10 ** n) / 10 ** n;

  /* ---------------- New York time ---------------- */
  let off = null, offAt = 0;
  function nyOffset(ms) {
    if (off != null && Math.abs(ms - offAt) < 600000) return off;
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit",
    }).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
    const local = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute);
    off = Math.round((local - Math.floor(ms / 60000) * 60000) / 60000);
    offAt = ms;
    return off;
  }
  function ny(ms) {
    const l = new Date(ms + nyOffset(ms) * 60000);
    return { date: l.toISOString().slice(0, 10), m: l.getUTCHours() * 60 + l.getUTCMinutes(), s: l.getUTCSeconds() };
  }
  // Alpaca timestamps carry nanoseconds; Date.parse wants at most milliseconds.
  const parseTs = (t) => Date.parse(String(t).replace(/(\.\d{3})\d+/, "$1"));

  /* ---------------- Barak's Gap & Go (mirror of scanner/track.py) ---------------- */
  function fiveMin(session) {
    const out = [];
    for (const b of session) {
      const label = hhmm(b.m - (b.m % 5));
      const c = out[out.length - 1];
      if (c && c.label === label) { c.h = Math.max(c.h, b.h); c.l = Math.min(c.l, b.l); c.c = b.c; }
      else out.push({ label, o: b.o, h: b.h, l: b.l, c: b.c });
    }
    return out;
  }

  // Barak (video 8): a stop goes just beyond a round number (27.01, not 26.95), when one is near.
  function roundStop(stop, entry, up, reach = 0.25) {
    const risk = Math.abs(entry - stop);
    if (risk <= 0 || !reach) return stop;
    const whole = up ? Math.floor(stop + 1e-9) : Math.ceil(stop - 1e-9);
    if (Math.abs(whole - stop) > reach * risk) return stop;
    return rnd(up ? whole - 0.01 : whole + 0.01);
  }

  function plan(entry, stop, up, targetR, reach) {
    if (reach) stop = roundStop(stop, entry, up, reach);
    const risk = Math.abs(entry - stop);
    return { entry, stop, target: rnd(up ? entry + risk * targetR : entry - risk * targetR, 4) };
  }

  // After the entry: a wick through the stop is a shakeout, a close beyond it is the exit;
  // after the first target the rest is held with the stop at the entry.
  function follow(entry, bars, up) {
    const beyond = (px, lvl) => (up ? px <= lvl : px >= lvl);
    for (const b of bars) {
      const t = hhmm(b.m);
      if (entry.state === "signal") {
        if (beyond(b.c, entry.stop)) { Object.assign(entry, { state: "stopped", stopped_at: t, exit: b.c }); break; }
        if (beyond(up ? b.l : b.h, entry.stop) && !("spike_at" in entry)) entry.spike_at = t;
        if (up ? b.h >= entry.target : b.l <= entry.target) Object.assign(entry, { state: "target", target_at: t });
      } else if (entry.state === "target" && !("rest_out_at" in entry) && beyond(b.c, entry.entry)) {
        entry.rest_out_at = t;
      }
    }
    return entry;
  }

  function setupOf(session, up, cutoff, minutes = 30, noEntry = 5, targetR = 1.0, reach = null) {
    const end = OPEN + minutes, earliest = OPEN + noEntry;
    let counter = false, extreme = null, prev = null;
    for (let i = 0; i < session.length; i++) {
      const b = session[i];
      if (b.m >= end) break;
      if (up ? b.c < b.o : b.c > b.o) counter = true;
      if (counter) extreme = up ? Math.min(extreme ?? b.l, b.l) : Math.max(extreme ?? b.h, b.h);
      const breaks = prev !== null && (up ? b.c > prev.h : b.c < prev.l);
      const withGap = up ? b.c > b.o : b.c < b.o;
      if (counter && withGap && breaks && b.m >= earliest) {
        const entry = { state: "signal", time: hhmm(b.m), ...plan(b.c, extreme, up, targetR, reach) };
        return follow(entry, session.slice(i + 1), up);
      }
      prev = b;
    }
    if (cutoff < end) return { state: "waiting" };
    return { state: counter ? "none" : "straight" };
  }

  // Gap & Go at the open (video 8): the first 1-minute candle with the gap, enter at its close.
  function goSetupOf(session, up, atr, stopAtr = 0.1, targetR = 1.0, reach = null) {
    if (!session.length) return { state: "waiting" };
    const b = session[0];
    if (b.m !== OPEN || !(up ? b.c > b.o : b.c < b.o)) return { state: "none" };
    const pad = atr ? stopAtr * atr : 0;
    const entry = { state: "signal", time: hhmm(b.m), ...plan(b.c, up ? b.l - pad : b.h + pad, up, targetR, reach) };
    return follow(entry, session.slice(1), up);
  }

  function marketAt(session, time, up) {
    const m = toMin(time), start = m - (m % 5);
    const part = session.filter((b) => b.m >= start && b.m <= m);
    if (!part.length) return null;
    const o = part[0].o, c = part[part.length - 1].c;
    const candle = c > o ? "green" : c < o ? "red" : "flat";
    return { candle, candle_time: hhmm(start), aligned: candle === "flat" ? null : (candle === "green") === up };
  }

  function resultPct(setup, price, up, partial = 75) {
    const move = (px) => (up ? 1 : -1) * pct(setup.entry, px);
    if (setup.state === "stopped") return rnd(move(setup.exit));
    if (setup.state === "target") {
      const rest = setup.rest_out_at ? 0 : move(price), p = partial / 100;
      return rnd(p * move(setup.target) + (1 - p) * rest);
    }
    return rnd(move(price));
  }

  // bars: complete 1-minute bars before `cutoff` (premarket included); cur: the minute in progress, if any.
  function stats(bars, cutoff, cur) {
    const win = bars.filter((b) => b.m >= PRE && b.m < Math.min(cutoff, CLOSE));
    if (cur && cur.m >= PRE && cur.m < CLOSE) win.push(cur);
    if (!win.length) return null;
    const reg = win.filter((b) => b.m >= OPEN);
    return {
      win, reg, last: win[win.length - 1].c, last_time: hhmm(win[win.length - 1].m),
      open: reg.length ? reg[0].o : null,
      high: reg.length ? Math.max(...reg.map((b) => b.h)) : null,
      low: reg.length ? Math.min(...reg.map((b) => b.l)) : null,
    };
  }

  function trackQuote(bars, row, cutoff, tcfg = {}, cur = null) {
    const st = stats(bars, cutoff, cur);
    if (!st || st.open == null) return null;
    const prev = row.prev_close, op = st.open, price = st.last;
    const up = row.direction === "up";
    const gapAtOpen = op - prev;
    const fill = gapAtOpen === 0 || (gapAtOpen > 0) !== up ? 100 : Math.max(0, ((op - price) / gapAtOpen) * 100);
    const changeOpen = pct(op, price);
    const session = bars.filter((b) => b.m >= OPEN && b.m < Math.min(cutoff, CLOSE));
    const reach = tcfg.round_stops ? tcfg.round_stop_reach ?? 0.25 : null;
    const setup = setupOf(session, up, cutoff, tcfg.setup_minutes ?? 30, tcfg.no_entry_minutes ?? 5, tcfg.target_r ?? 1.0, reach);
    const go = goSetupOf(session, up, row.atr, tcfg.go_stop_atr ?? 0.1, tcfg.target_r ?? 1.0, reach);
    for (const su of [setup, go]) if (su.entry != null) su.result_pct = resultPct(su, price, up, tcfg.partial_pct ?? 75);
    go.strong = Math.abs(row.gap_pct || 0) >= (tcfg.go_strong_gap_pct ?? 10) && !!row.earnings;
    return {
      price, open: op, high: st.high, low: st.low,
      open_gap_pct: rnd(pct(prev, op)),
      change_from_open_pct: rnd(changeOpen),
      change_from_prev_close_pct: rnd(pct(prev, price)),
      gap_fill_pct: rnd(fill, 1),
      status: fill >= 100 ? "filled" : (changeOpen >= 0) === up ? "holding" : "fading",
      setup, go, last_time: st.last_time,
      series: fiveMin(st.reg).map((c) => [c.label, c.c]),
    };
  }

  function marketQuote(bars, cutoff, prevClose, cur = null) {
    const st = stats(bars, cutoff, cur);
    if (!st || st.open == null) return null;
    const candles = fiveMin(st.reg), last = candles[candles.length - 1];
    return {
      price: st.last, open: st.open,
      change_from_open_pct: rnd(pct(st.open, st.last)),
      change_from_prev_close_pct: prevClose ? rnd(pct(prevClose, st.last)) : null,
      candle: last.c > last.o ? "green" : last.c < last.o ? "red" : "flat",
      candle_time: last.label, day_high: st.high, at_high: st.last >= st.high * 0.999,
      last_time: st.last_time, series: candles.map((c) => [c.label, c.c]),
    };
  }

  /* ---------------- the WebSocket feed ---------------- */
  // status: off | connecting | live | badkey | limit | error
  class Feed {
    constructor({ key, secret, onData, onStatus }) {
      Object.assign(this, { key, secret, onData, onStatus });
      this.status = "off"; this.error = ""; this.ws = null; this.symbols = []; this.date = null;
      this.bars = {}; this.cur = {}; this.lastAt = 0; this.retry = 0; this.timer = null; this.stopped = true;
    }
    setStatus(s, err = "") {
      if (s === this.status && err === this.error) return;
      this.status = s; this.error = err; this.onStatus?.(s, err);
    }
    // The day's minutes saved on this device (kept when the same day is loaded again).
    load(date, saved) {
      if (this.date !== date) { this.bars = {}; this.cur = {}; this.date = date; }
      if (saved) for (const [s, rows] of Object.entries(saved)) {
        const map = (this.bars[s] ||= new Map());
        for (const [m, o, h, l, c, v] of rows) if (!map.has(m)) map.set(m, { m, o, h, l, c, v });
      }
    }
    start(symbols) {
      const same = !this.stopped && symbols.join() === this.symbols.join();
      this.symbols = symbols;
      if (same) return;
      this.stopped = false;
      if (this.ws && this.status === "live") return this.subscribe();
      if (!this.ws) this.connect();
    }
    stop() {
      this.stopped = true;
      clearTimeout(this.timer);
      if (this.ws) { this.ws.onclose = null; try { this.ws.close(); } catch {} this.ws = null; }
      this.setStatus("off");
    }
    connect() {
      clearTimeout(this.timer);
      this.setStatus("connecting");
      let ws;
      try { ws = new WebSocket(URL_IEX); } catch { return this.later(); }
      this.ws = ws;
      ws.onmessage = (e) => { let msgs; try { msgs = JSON.parse(e.data); } catch { return; } for (const m of [].concat(msgs)) this.handle(m); };
      ws.onclose = () => { this.ws = null; if (!this.stopped && this.status !== "badkey") this.later(); };
      ws.onerror = () => {};
    }
    later(ms) {
      if (this.stopped) return;
      if (this.status !== "limit") this.setStatus("error", this.error || "network");
      const wait = ms ?? Math.min(30000, 2000 * 2 ** this.retry++);
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.connect(), wait);
    }
    subscribe() {
      const old = this.subscribed || [];
      const gone = old.filter((s) => !this.symbols.includes(s));
      if (gone.length) this.send({ action: "unsubscribe", trades: gone, bars: gone });
      this.send({ action: "subscribe", trades: this.symbols, bars: this.symbols });
      this.subscribed = this.symbols.slice();
    }
    send(o) { try { this.ws?.send(JSON.stringify(o)); } catch {} }
    handle(m) {
      this.lastAt = Date.now();
      if (m.T === "success" && m.msg === "connected") return this.send({ action: "auth", key: this.key, secret: this.secret });
      if (m.T === "success" && m.msg === "authenticated") { this.retry = 0; this.subscribed = []; this.subscribe(); return this.setStatus("live"); }
      if (m.T === "error") {
        // 402 auth failed, 406 connection limit exceeded (the app open on another device), 405 symbol limit.
        if (m.code === 402 || m.code === 401) { this.setStatus("badkey", m.msg); this.stopped = true; return this.ws?.close(); }
        if (m.code === 406) { this.setStatus("limit", m.msg); this.ws?.close(); return this.later(30000); }
        return this.setStatus("error", `${m.code} ${m.msg || ""}`.trim());
      }
      if (m.T === "t") return this.trade(m);
      if (m.T === "b") return this.bar(m);
    }
    trade(t) {
      const ms = parseTs(t.t);
      if (!(t.p > 0) || Number.isNaN(ms)) return;
      const { date, m } = ny(ms);
      if (date !== this.date) return;
      const cur = this.cur[t.S], v = t.s || 0;
      if (cur && cur.m === m) { cur.h = Math.max(cur.h, t.p); cur.l = Math.min(cur.l, t.p); cur.c = t.p; cur.v += v; }
      else if (!cur || cur.m < m) {
        if (cur) this.keep(t.S, cur);
        this.cur[t.S] = { m, o: t.p, h: t.p, l: t.p, c: t.p, v };
      }
      this.onData?.();
    }
    bar(b) {
      const { date, m } = ny(parseTs(b.t));
      if (date !== this.date) return;
      (this.bars[b.S] ||= new Map()).set(m, { m, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v, x: 1 });
      this.onData?.();
    }
    keep(sym, cur) {
      const map = (this.bars[sym] ||= new Map());
      if (!map.get(cur.m)?.x) map.set(cur.m, { ...cur });   // Alpaca's own minute bar wins over ours
    }
    // Complete minutes before `now`, and the minute in progress.
    view(sym, now) {
      const map = new Map(this.bars[sym] || []);
      let cur = this.cur[sym] || null;
      if (cur && cur.m < now) { if (!map.get(cur.m)?.x) map.set(cur.m, cur); cur = null; }
      return { done: [...map.values()].filter((b) => b.m < now).sort((a, b) => a.m - b.m), cur };
    }
    dump() {
      const out = {};
      for (const s of Object.keys(this.bars)) {
        const map = new Map(this.bars[s]);
        const c = this.cur[s];
        if (c && !map.has(c.m)) map.set(c.m, c);
        out[s] = [...map.values()].sort((a, b) => a.m - b.m).map((b) => [b.m, b.o, b.h, b.l, b.c, b.v]);
      }
      return out;
    }
  }

  // One-off key check: connect, authenticate, close. Resolves ok | badkey | limit | network.
  function testKey(key, secret) {
    return new Promise((resolve) => {
      let ws, done = false;
      const end = (r) => { if (done) return; done = true; try { ws.close(); } catch {} resolve(r); };
      try { ws = new WebSocket(URL_IEX); } catch { return resolve("network"); }
      const timer = setTimeout(() => end("network"), 10000);
      ws.onmessage = (e) => {
        let msgs; try { msgs = [].concat(JSON.parse(e.data)); } catch { return; }
        for (const m of msgs) {
          if (m.T === "success" && m.msg === "connected") ws.send(JSON.stringify({ action: "auth", key, secret }));
          else if (m.T === "success" && m.msg === "authenticated") { clearTimeout(timer); end("ok"); }
          else if (m.T === "error") { clearTimeout(timer); end(m.code === 406 ? "limit" : m.code === 402 || m.code === 401 ? "badkey" : "network"); }
        }
      };
      ws.onclose = () => { clearTimeout(timer); end("network"); };
    });
  }

  // The scanner's delayed SIP minutes ([HH:MM, o, h, l, c, v]) first; live IEX minutes only after them.
  function merge(base, live) {
    const out = (base || []).map(([t, o, h, l, c, v]) => ({ m: toMin(t), o, h, l, c, v }));
    const last = out.length ? out[out.length - 1].m : -1;
    for (const b of live) if (b.m > last) out.push(b);
    return out;
  }

  return { PRE, OPEN, CLOSE, hhmm, toMin, ny, fiveMin, roundStop, setupOf, goSetupOf, marketAt, resultPct, trackQuote, marketQuote, merge, Feed, testKey };
})();

if (typeof module !== "undefined") module.exports = Live;
