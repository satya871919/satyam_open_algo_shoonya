
const $ = id => document.getElementById(id);
const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
const pc = (x, d = 2) => x == null ? "–" : (x > 0 ? "+" : "") + Number(x).toFixed(d) + "%";
const C = {up: "#2f9e5f", down: "#d6455d", upL: "#9fd8b5", downL: "#f0a9b5", ink: "#141a26", blue: "#3b5bdb", grid: "#dfe3ea"};
const NAMES = {NIFTY: "NIFTY", BANKNIFTY: "BANKNIFTY", SENSEX: "SENSEX"};
let D = null, BY = {}, PATHS = {}, LAST_FULL = 0, H = null, G = null;
let SIDE_FILTER = "all", SEC_FILTER = "ALL", SORT_BY = "disp", TILE_CHART = "candles";
let AT = null, SM_PLAY = null;
const nowMin = () => Math.max(1, Math.min(375, Math.floor((Date.now() / 1000 + 19800) % 86400 / 60) - 555));
const atTimeStr = m => { const tot = 555 + m; return `${String(Math.floor(tot / 60)).padStart(2, "0")}:${String(tot % 60).padStart(2, "0")}`; };
const atFO = s => AT == null ? s.from_open : valAt(s.path || [], AT);
const atDP = s => {
  if (AT == null) return s.disp;
  const fo = atFO(s);
  return s.from_open ? (fo / s.from_open) * s.disp : fo;
};

function setupScore(s) {
  const r = s.read || {};
  let sc = Math.min(40, Math.round(Math.abs(s.disp || 0) * 18));
  if (r.struct) sc += 25;
  if (r.ob) sc += 15;
  if (r.fvg) sc += 10;
  if (s.liq && s.liq.length) sc += 10;
  return Math.max(10, Math.min(100, sc));
}

function drawCandles(cv, bars) {
  const dpr = devicePixelRatio || 1, W = cv.clientWidth, Hh = cv.clientHeight;
  if (!W || !Hh) return;
  cv.width = W * dpr; cv.height = Hh * dpr;
  const x = cv.getContext("2d"); x.setTransform(dpr, 0, 0, dpr, 0, 0); x.clearRect(0, 0, W, Hh);
  if (!bars || bars.length < 2) return;
  const lo = Math.min(...bars.map(b => b[2])), hi = Math.max(...bars.map(b => b[1])), pad = (hi - lo) * .1 || 1;
  const Y = v => Hh - 4 - (v - (lo - pad)) / ((hi + pad) - (lo - pad)) * (Hh - 8);
  const n = bars.length, w = W / n, bw = Math.max(1.8, w * .6);
  bars.forEach((b, i) => {
    const up = b[3] >= b[0], col = up ? C.up : C.down;
    const cx = i * w + w * .5;
    x.strokeStyle = col; x.lineWidth = 1;
    x.beginPath(); x.moveTo(cx, Y(b[1])); x.lineTo(cx, Y(b[2])); x.stroke();
    const top = Y(Math.max(b[0], b[3])), bot = Y(Math.min(b[0], b[3]));
    x.fillStyle = col;
    x.fillRect(cx - bw * .5, top, bw, Math.max(1.5, bot - top));
  });
  const last = bars.at(-1)[3], ly = Y(last);
  x.strokeStyle = C.ink; x.setLineDash([2, 2]); x.lineWidth = 1; x.beginPath(); x.moveTo(0, ly); x.lineTo(W, ly); x.stroke(); x.setLineDash([]);
}

// ---------- ladder chart: each bar a column of short dashes up to its close ----------
function ladder(cv, bars, opt = {}) {
  const dpr = devicePixelRatio || 1, W = cv.clientWidth, Hh = cv.clientHeight;
  if (!W || !Hh) return;
  cv.width = W * dpr; cv.height = Hh * dpr;
  const x = cv.getContext("2d"); x.setTransform(dpr, 0, 0, dpr, 0, 0); x.clearRect(0, 0, W, Hh);
  if (!bars || bars.length < 2) return;
  const lo = Math.min(...bars.map(b => b[2])), hi = Math.max(...bars.map(b => b[1])), pad = (hi - lo) * .08 || 1;
  const Y = v => Hh - 3 - (v - (lo - pad)) / ((hi + pad) - (lo - pad)) * (Hh - 6);
  const n = bars.length, w = W / n, step = opt.step || 3, base = bars[0][0];
  bars.forEach((b, i) => {
    const up = b[3] >= base, top = Y(b[3]);
    x.fillStyle = up ? (b[3] >= b[0] ? C.up : "#5cbf86") : (b[3] < b[0] ? C.down : "#e88a9a");
    for (let y = Hh - 2; y > top; y -= step) x.fillRect(i * w + .5, y, Math.max(1, w - 1.2), 1.1);
  });
  const last = bars.at(-1)[3], ly = Y(last);
  x.strokeStyle = C.ink; x.setLineDash([2, 2]); x.lineWidth = 1; x.beginPath(); x.moveTo(0, ly); x.lineTo(W, ly); x.stroke(); x.setLineDash([]);
  return ly;
}

// ---------- index cards ----------
function cards() {
  $("cards").innerHTML = ["NIFTY", "BANKNIFTY", "SENSEX"].map(k => {
    const x = D.indices[k]; if (!x) return `<div class="icard"></div>`;
    const r = x.read || {}, st = r.struct, ob = r.ob, liq = r.liq || {};
    const exp = x.expiry ? new Date(x.expiry + "T00:00:00").toLocaleDateString("en-GB", {day: "2-digit", month: "short"}).toUpperCase() : "–";
    return `<div class="icard ${x.pct < 0 ? "neg" : ""}" data-k="i:${k}" data-v="${x.ltp}" onclick="openChart('${k}')"><canvas id="ic_${k}"></canvas>
      <div class="lab"><b>${NAMES[k]} INDEX</b><span class="${x.pct >= 0 ? "up" : "down"}">${pc(x.pct)}</span>${x.delay > 300 ? ' <span class="muted">· 15 min late</span>' : ""}<br>${st ? `<span class="tag ${st.dir} ${st.type === "CHoCH" ? "choch" : ""}">${st.type} ${st.dir === "bull" ? "↑" : "↓"}</span>` : ""}</div>
      <div class="px" style="position:absolute;right:0;top:22px;background:var(--ink);color:#fff;font-size:10.5px;font-weight:700;padding:1px 5px;z-index:2">${Number(x.ltp).toLocaleString("en-IN", {minimumFractionDigits: 2})} ◂</div>
      <div class="foot"><span><span class="muted">OB</span> <b>${ob ? Math.abs(ob.dist_pct) + "% " + (ob.dist_pct < 0 ? "below" : "above") : "–"}</b><br><span class="muted">LIQ</span> <b>${liq.swept && liq.swept.length ? liq.swept.join(", ") + " swept" : "not swept"}</b></span><span class="exp">${exp}</span></div></div>`;
  }).join("");
  ["NIFTY", "BANKNIFTY", "SENSEX"].forEach(k => D.indices[k] && ladder($("ic_" + k), D.indices[k].bars, {step: 3}));
}

// ---------- geometry of the stage ----------
const yScale = v => Math.sign(v) * Math.log1p(Math.abs(v) / .12);
function geometry() {
  const st = $("stage"), W = st.clientWidth, Hs = st.clientHeight;
  const tilesW = Math.round(W * .37), wfW = Math.round(W * .065), gap = Math.round(W * .07);
  const chartR = W - tilesW - gap - wfW, beadsH = 84;
  const CH = 118, L = CH + 34, T = beadsH + 16, B = Hs - 18;      // sector chips get their own column on the left
  // the axis follows the day: as far up and down as the stocks went (outliers clipped), zero where it falls
  const vals = D.stocks.map(s => s.from_open).sort((a, b) => a - b), q = f => vals[Math.floor(f * (vals.length - 1))];
  const hiV = Math.max(.4, Math.min(8, q(.985))), loV = Math.min(-.4, Math.max(-8, q(.015)));
  const tTop = yScale(hiV), tBot = yScale(loV), lim = Math.max(hiV, -loV);
  const Y = v => T + (tTop - yScale(Math.max(loV, Math.min(hiV, v)))) / (tTop - tBot) * (B - T);
  const nm = AT != null ? Math.max(5, AT) : nowMin(), X = m => L + m / nm * (chartR - L);
  return {W, Hs, L, CH, T, B, chartR, wfL: chartR, wfR: chartR + wfW, tilesL: W - tilesW, tilesW, beadsH, Y, X, lim, hiV, loV, nm};
}

// ---------- tiles ----------
const COLS = [[13, 20], [8, 12], [4, 7], [1, 3]];
var SPR_DATA = null, SPR_TF = "15m", SPR_TAB = "pre";
function spShortTime(entryTime) {
  if (!entryTime || entryTime === "-") return "";
  var m = String(entryTime).match(/(\d{1,2}:\d{2})(?::\d{2})?\s*(AM|PM)?/i);
  return m ? (m[1] + (m[2] ? m[2].toLowerCase() : "")) : String(entryTime);
}
function spBadgeHTML(sym) {
  const sp = SPR_DATA && SPR_DATA.by_sym ? SPR_DATA.by_sym[sym] : null;
  if (!sp) return "";
  const st = sp.status || "";
  const tm = spShortTime(sp.entry_time);
  const tStr = tm ? ` · ${tm}` : "";
  const tip = sp.entry_time && sp.entry_time !== "-" ? ` title="${esc((sp.trend || "") + " @ " + sp.entry_time)}"` : "";
  if (st === "FRESH BUY") return `<span class="sp-badge fbuy"${tip}>⚡FRESH BUY${tStr}</span>`;
  if (st === "FRESH SELL") return `<span class="sp-badge fsell"${tip}>⚡FRESH SELL${tStr}</span>`;
  if (st === "READY -> BUY") return `<span class="sp-badge rbuy"${tip}>⏳READY BUY${tStr}</span>`;
  if (st === "READY -> SELL") return `<span class="sp-badge rsell"${tip}>⏳READY SELL${tStr}</span>`;
  if (sp.trend === "BUY") return `<span class="sp-badge abuy"${tip}>SP BUY${tStr}</span>`;
  if (sp.trend === "SELL") return `<span class="sp-badge asell"${tip}>SP SELL${tStr}</span>`;
  return "";
}
function tileHTML(s, big) {
  if (!s) return `<div class="tile" style="visibility:hidden"></div>`;
  const r = s.read || {}, st = r.struct, side = s.side, sc = setupScore(s);
  const stars = Math.max(1, Math.min(5, Math.ceil(Math.abs(s.disp) / 0.8)));
  const tag = st ? `<span class="tag ${st.dir} ${st.type === "CHoCH" ? "choch" : ""}">${st.type} ${st.dir === "bull" ? "↑" : "↓"}</span>` : "";
  const spb = spBadgeHTML(s.sym);
  const det = big ? `<div class="det">ST ${st ? `<b class="${st.dir === "bull" ? "up" : "down"}">${st.type} ${st.dir === "bull" ? "↑" : "↓"}</b> ${st.time}` : "–"}${r.ob ? `<br>OB ${Math.abs(r.ob.dist_pct)}% ${r.ob.dist_pct < 0 ? "below" : "above"}` : ""}${r.fvg ? `<br>FVG ${Math.abs(r.fvg.dist_pct)}% ${r.fvg.dist_pct < 0 ? "below" : "above"}` : ""}<br>LIQ ${s.liq && s.liq.length ? `<span style="color:var(--gold)">${s.liq.join(" + ")} swept</span>` : "not swept"}</div>` : "";
  return `<div class="tile ${side} ${big ? "big" : ""}" data-s="${s.sym}" data-k="t:${s.sym}" data-v="${s.ltp}">
    <canvas></canvas><div class="lab">${big ? `<span class="logo" style="color:${side === "bull" ? "var(--up)" : "var(--down)"}">${esc(s.sym[0])}</span>` : ""}<b style="display:inline">${esc(s.sym)}</b> <span style="font-size:9px;opacity:.75">[${sc}]</span><br><span class="${s.pct >= 0 ? "up" : "down"}">${pc(s.pct)}</span>${big ? `<br><span class="stars ${side === "bull" ? "up" : "down"}">${"●".repeat(stars)}<span style="opacity:.25">${"●".repeat(5 - stars)}</span></span> ${spb}` : `<br>${tag} ${spb}`}</div>
    <span class="rk ${side === "bull" ? "up" : "down"}">${String(s.rank).padStart(2, "0")}</span>${big || s.rank <= 7 ? `<span class="px" ${big ? 'style="bottom:46%"' : ""}>${s.ltp.toLocaleString("en-IN", {minimumFractionDigits: 2})}</span>` : ""}${det}</div>`;
}
function sortedSideList(side) {
  let arr = (side === "bull" ? D.bull : D.bear).map(sym => BY[sym]).filter(Boolean);
  if (SEC_FILTER !== "ALL") arr = arr.filter(s => s.sector === SEC_FILTER);
  if (SORT_BY === "score") arr.sort((a, b) => setupScore(b) - setupScore(a));
  else if (SORT_BY === "pct") arr.sort((a, b) => side === "bull" ? b.pct - a.pct : a.pct - b.pct);
  else if (SORT_BY === "alpha") arr.sort((a, b) => a.sym.localeCompare(b.sym));
  return arr.map(s => s.sym);
}
function tiles() {
  const g = G, half = (g.Hs - 6) / 2;
  $("tiles").style.width = g.tilesW + "px";
  const widths = [1, 1.05, 1.25, 1.6], tot = widths.reduce((a, b) => a + b);
  const showBull = SIDE_FILTER === "all" || SIDE_FILTER === "bull";
  const showBear = SIDE_FILTER === "all" || SIDE_FILTER === "bear";
  const bullList = sortedSideList("bull");
  const bearList = sortedSideList("bear");
  $("hbull").style.display = showBull ? "flex" : "none";
  $("hbear").style.display = showBear ? "flex" : "none";
  for (const [side, el, list, visible] of [
    ["bull", $("hbull"), bullList, showBull],
    ["bear", $("hbear"), bearList, showBear],
  ]) {
    if (!visible) continue;
    if (SIDE_FILTER === "all") {
      el.style.top = (side === "bull" ? 0 : half + 6) + "px"; el.style.height = half + "px";
    } else {
      el.style.top = "0px"; el.style.height = g.Hs + "px";
    }
    el.innerHTML = COLS.map(([a, b], i) => {
      let ranks = []; for (let r = a; r <= b; r++) ranks.push(r);
      if (side === "bear" && SIDE_FILTER === "all") ranks.reverse();
      return `<div class="col" style="width:${widths[i] / tot * 100}%">${ranks.map(r => tileHTML(BY[list[r - 1]], i === 3)).join("")}</div>`;
    }).join("");
  }
  document.querySelectorAll(".tile[data-s]").forEach(t => {
    const s = BY[t.dataset.s];
    const bars = s && s.bars ? s.bars.slice(-28) : null;
    if (TILE_CHART === "candles") drawCandles(t.querySelector("canvas"), bars);
    else ladder(t.querySelector("canvas"), bars, {step: t.classList.contains("big") ? 3 : 2.5});
    t.onmouseenter = e => setH({type: "stock", key: t.dataset.s}, e);
    t.onmousemove = e => tip(BY[t.dataset.s], e);
    t.onmouseleave = () => setH(null);
    t.onclick = () => openChart(t.dataset.s);
  });
}

// ---------- sector chips ----------
function chips() {
  const g = G;
  $("chips").style.left = "0px"; $("chips").style.top = g.T + "px"; $("chips").style.height = (g.B - g.T) + "px"; $("chips").style.width = g.CH + "px";
  const secs = D.sectors, room = Math.max(4, Math.floor((g.B - g.T + 2) / 21));
  $("chips").innerHTML = secs.slice(0, room).map(s => `<div class="chip ${SEC_FILTER === s.name ? "on" : ""}" data-sec="${esc(s.name)}"><div class="h"><span>${esc(s.name)}</span><span class="${s.pct >= 0 ? "up" : "down"}">${pc(s.pct)}</span></div>
    <div class="seg">${"<i></i>".repeat(Math.min(s.up, 24))}${'<i class="d"></i>'.repeat(Math.min(s.down, 24))}</div></div>`).join("");
  document.querySelectorAll(".chip").forEach(c => {
    c.onmouseenter = () => setH({type: "sector", key: c.dataset.sec});
    c.onmouseleave = () => setH(null);
    c.onclick = () => {
      SEC_FILTER = SEC_FILTER === c.dataset.sec ? "ALL" : c.dataset.sec;
      $("fsec").value = SEC_FILTER;
      render();
    };
  });
  const secSel = $("fsec");
  if (secSel && D.sectors) {
    const prev = SEC_FILTER;
    secSel.innerHTML = `<option value="ALL">All sectors (${D.stocks.length})</option>` +
      D.sectors.slice().sort((a, b) => b.n - a.n).map(s => `<option value="${esc(s.name)}">${esc(s.name)} (${s.n})</option>`).join("");
    secSel.value = prev;
  }
  if ($("fc_all")) {
    $("fc_all").textContent = D.stocks.length;
    $("fc_bull").textContent = D.bull.length;
    $("fc_bear").textContent = D.bear.length;
  }
}

// ---------- smooth moves between refreshes: values glide from the old reading to the new one ----------
let PREV = {}, ANIM = {t0: 0, from: {}};
const ease = t => 1 - Math.pow(1 - t, 3);
function animK() { return Math.min(1, (performance.now() - ANIM.t0) / 650); }
function FO(s) { const target = atFO(s); const f = ANIM.from[s.sym]; if (!f || AT != null) return target; const k = ease(animK()); return f[0] + (target - f[0]) * k; }
function DP(s) { const target = atDP(s); const f = ANIM.from[s.sym]; if (!f || AT != null) return target; const k = ease(animK()); return f[1] + (target - f[1]) * k; }
function animate() {
  ANIM.t0 = performance.now(); ANIM.from = PREV;
  const step = () => { draw(); beads(); if (animK() < 1) requestAnimationFrame(step); };
  requestAnimationFrame(step);
}
// ---------- the big canvas: lines, waterfall, connectors, zero line ----------
const matches = s => {
  if (SIDE_FILTER === "bull" && s.side !== "bull") return false;
  if (SIDE_FILTER === "bear" && s.side !== "bear") return false;
  if (SEC_FILTER !== "ALL" && s.sector !== SEC_FILTER) return false;
  return !H || (H.type === "stock" ? s.sym === H.key : s.sector === H.key);
};
const hasFilter = () => Boolean(H) || SIDE_FILTER !== "all" || SEC_FILTER !== "ALL";
let PTS = {}, ROWS = [], CONN = [];
function smoothPath(x, pts) {
  if (pts.length < 2) return;
  x.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length - 1; i++) { const mx = (pts[i][0] + pts[i + 1][0]) / 2, my = (pts[i][1] + pts[i + 1][1]) / 2; x.quadraticCurveTo(pts[i][0], pts[i][1], mx, my); }
  x.lineTo(pts.at(-1)[0], pts.at(-1)[1]);
}
function draw() {
  if (!D || !G) return;
  const g = G, cv = $("bg"), dpr = devicePixelRatio || 1;
  cv.width = g.W * dpr; cv.height = g.Hs * dpr;
  const x = cv.getContext("2d"); x.setTransform(dpr, 0, 0, dpr, 0, 0); x.clearRect(0, 0, g.W, g.Hs);
  const y0 = g.Y(0);
  // axis and grid
  x.font = "10px JetBrains Mono"; x.fillStyle = window.__isDark() ? "#9ca3af" : "#6b7385"; x.strokeStyle = C.grid; x.lineWidth = 1;
  [5, 3, 2, 1, .5, .2, 0, -.2, -.5, -.75, -1, -1.5, -2, -3, -5].filter(v => v <= g.hiV + 1e-9 && v >= g.loV - 1e-9).forEach(v => {
    const y = g.Y(v); x.beginPath(); x.moveTo(g.L, y); x.lineTo(g.chartR, y); x.stroke(); x.fillText((v > 0 ? "+" : "") + v, g.CH + 6, y + 3);
  });
  for (let m = 45; m < g.nm; m += 60) { const xx = g.X(m); x.beginPath(); x.moveTo(xx, g.T); x.lineTo(xx, g.B); x.stroke(); }
  [["09:15", 0], ["10:00", 45], ["11:00", 105], ["12:00", 165], ["13:00", 225], ["14:00", 285], ["15:00", 345]].forEach(([t, m]) => { if (m < g.nm - 20) x.fillText(t, g.X(m) - 14, g.Hs - 4); });
  const tnow = new Date().toLocaleTimeString("en-GB", {timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit"});
  x.fillStyle = C.ink; x.fillText(tnow, g.chartR - 16, g.Hs - 4);
  // side bar: green above zero, red below
  x.fillStyle = C.up; x.fillRect(g.L - 6, g.T, 2, y0 - g.T); x.fillStyle = C.down; x.fillRect(g.L - 6, y0, 2, g.B - y0);
  // stock lines
  PTS = {};
  const ordered = D.stocks.slice().sort((a, b) => (matches(a) ? 1 : 0) - (matches(b) ? 1 : 0));
  for (const s of ordered) {
    const rawP = s.path || [];
    const p = AT != null ? rawP.filter(q => q[0] <= AT) : rawP;
    if (p.length < 2) continue;
    const pts = []; for (let i = 0; i < p.length; i += 3) pts.push([g.X(p[i][0]), g.Y(p[i][1])]);
    pts.push([g.X(AT != null ? AT : p.at(-1)[0]), g.Y(FO(s))]);
    PTS[s.sym] = pts;
    const strong = s.rank <= 20, up = FO(s) >= 0, m = matches(s);
    if (hasFilter() && !m) { x.strokeStyle = up ? "rgba(47,158,95,.08)" : "rgba(214,69,93,.08)"; x.lineWidth = 1; }
    else if (H && H.type === "stock") { x.strokeStyle = C.ink; x.lineWidth = 2.6; }
    else if (hasFilter()) { x.strokeStyle = up ? C.up : C.down; x.lineWidth = 1.8; }
    else { x.strokeStyle = up ? (strong ? "rgba(47,158,95,.9)" : "rgba(47,158,95,.28)") : (strong ? "rgba(214,69,93,.9)" : "rgba(214,69,93,.28)"); x.lineWidth = strong ? 1.4 : 1; }
    x.beginPath(); smoothPath(x, pts); x.stroke();
    if ((strong && !H) || (H && m)) {
      x.fillStyle = H && H.type === "stock" ? C.ink : up ? C.up : C.down;
      ((s.read || {}).ev || []).forEach(([mm]) => { if (mm <= g.nm) { const yy = g.Y(valAt(p, mm)); x.beginPath(); x.arc(g.X(mm), yy, 2.4, 0, 7); x.fill(); } });
    }
  }
  // indices, dashed
  x.setLineDash([5, 4]); x.lineWidth = 1.5;
  for (const k of ["SENSEX", "NIFTY", "BANKNIFTY"]) {
    const i = D.indices[k]; if (!i || !i.path || i.path.length < 2) continue;
    const pts = []; for (let j = 0; j < i.path.length; j += 3) pts.push([g.X(i.path[j][0]), g.Y(i.path[j][1])]);
    x.strokeStyle = H ? "rgba(59,91,219,.25)" : C.blue; x.beginPath(); smoothPath(x, pts); x.stroke();
    const lp = pts.at(-1); x.setLineDash([]); x.font = "700 9.5px JetBrains Mono"; const tw = x.measureText(k).width;
    x.fillStyle = window.__isDark() ? "#18181f" : "#fff"; x.fillRect(lp[0] - tw - 10, lp[1] - 7, tw + 6, 13); x.fillStyle = C.blue; x.fillText(k, lp[0] - tw - 7, lp[1] + 3); x.setLineDash([5, 4]);
  }
  x.setLineDash([]);
  // waterfall: every stock now, strongest at the top; positives fill down to the zero line
  const bull = D.bull.map(s => BY[s]).filter(Boolean), bear = D.bear.map(s => BY[s]).filter(Boolean).reverse();
  const rows = [], wfW = g.wfR - g.wfL - 4;
  const mxd = Math.max(1, ...D.stocks.map(s => Math.abs(DP(s))));
  bull.forEach((s, i) => rows.push({s, y: g.T + (i + .5) * (y0 - g.T) / bull.length, h: (y0 - g.T) / bull.length}));
  bear.forEach((s, i) => rows.push({s, y: y0 + (i + .5) * (g.B - y0) / bear.length, h: (g.B - y0) / bear.length}));
  ROWS = rows;
  for (const r of rows) {
    const s = r.s, up = s.side === "bull", strong = s.rank <= 20, m = matches(s);
    const len = Math.max(3, Math.abs(DP(s)) / mxd * wfW);
    x.fillStyle = H && H.type === "stock" && m ? C.ink : H && !m ? (up ? "rgba(47,158,95,.12)" : "rgba(214,69,93,.12)") : up ? (strong ? C.up : C.upL) : (strong ? C.down : C.downL);
    x.fillRect(g.wfL + 2, r.y - Math.max(.6, r.h * .35), len, Math.max(1.2, r.h * .7));
  }
  // brackets round the 20 strongest and the 20 weakest
  const brk = (a, b) => { const yA = a.y - a.h / 2 - 2, yB = b.y + b.h / 2 + 2; x.strokeStyle = C.ink; x.lineWidth = 1.5;
    [[g.wfL, 1], [g.wfR, -1]].forEach(([xx, d]) => { x.beginPath(); x.moveTo(xx + d * 6, yA); x.lineTo(xx, yA); x.lineTo(xx, yB); x.lineTo(xx + d * 6, yB); x.stroke(); }); };
  if (bull.length) brk(rows[0], rows[Math.min(19, bull.length - 1)]);
  if (bear.length) brk(rows[rows.length - Math.min(20, bear.length)], rows[rows.length - 1]);
  x.font = "9.5px JetBrains Mono"; x.fillStyle = window.__isDark() ? "#9ca3af" : "#6b7385";
  x.fillText(String(D.stocks.length), g.wfL - 24, y0 - 3); x.fillText(String(bear.length), g.wfR + 3, y0 - 3);
  // connectors from each of the 40 bars to its tile
  CONN = [];
  const st = $("stage").getBoundingClientRect();
  for (const r of rows) {
    if (r.s.rank > 20) continue;
    const t = document.querySelector(`.tile[data-s="${CSS.escape(r.s.sym)}"]`); if (!t) continue;
    const b = t.getBoundingClientRect(), tx = g.tilesL - 2, ty = b.top - st.top + b.height / 2;
    const m = matches(r.s), sel = H && H.type === "stock" && m;
    if (H && !m) continue;
    x.strokeStyle = sel ? C.ink : r.s.side === "bull" ? C.up : C.down; x.lineWidth = sel ? 2 : 1;
    x.setLineDash(sel ? [] : [4, 3]);
    const sx = g.wfR, cx = (sx + tx) / 2;
    x.beginPath(); x.moveTo(sx, r.y); x.bezierCurveTo(cx, r.y, cx, ty, tx, ty); x.stroke();
    CONN.push({sym: r.s.sym, side: r.s.side, rank: r.s.rank, sx, sy: r.y, cx, tx, ty});
  }
  x.setLineDash([]);
  // the zero line: across the chart, then an S-curve to the gap between the bullish and bearish tiles
  const divY = (g.Hs) / 2;
  x.strokeStyle = "#2c3e8f"; x.lineWidth = 1.6; x.beginPath(); x.moveTo(g.L, y0); x.lineTo(g.wfR, y0);
  const cx = (g.wfR + g.tilesL) / 2; x.bezierCurveTo(cx, y0, cx, divY, g.tilesL, divY); x.lineTo(g.W, divY); x.stroke();
  [[g.X(Math.min(g.nm * .55, 200)), y0], [g.wfL, y0], [g.wfR, y0], [g.tilesL, divY]].forEach(([a, b]) => { x.fillStyle = "#2c3e8f"; x.beginPath(); x.arc(a, b, 3, 0, 7); x.fill(); });
  // the hovered stock's own connector, even when it is not in the top 20
  if (H && H.type === "stock") {
    const r = rows.find(r => r.s.sym === H.key);
    if (r) { x.fillStyle = C.ink; x.fillRect(g.wfL + 2, r.y - 1.5, Math.max(4, Math.abs(DP(r.s)) / mxd * wfW), 3); }
  }
}
function valAt(p, m) { let v = 0; for (const q of p) { if (q[0] <= m) v = q[1]; else break; } return v; }

// ---------- beads ----------
let BEADS = [];
function beads() {
  const g = G, cv = $("beads"), W = g.wfR, Hb = g.beadsH, dpr = devicePixelRatio || 1;
  cv.style.width = W + "px"; cv.width = W * dpr; cv.height = Hb * dpr;
  const x = cv.getContext("2d"); x.setTransform(dpr, 0, 0, dpr, 0, 0); x.clearRect(0, 0, W, Hb);
  const L = 20, R = W - 22, ax = Hb - 26, lim = 4;
  const X = v => { const c = Math.max(-lim, Math.min(lim, v)); return L + (c + lim) / (2 * lim) * (R - L); };
  x.strokeStyle = window.__isDark() ? "#3f3f46" : "#c5ccd6"; x.lineWidth = 1; x.beginPath(); x.moveTo(L, ax); x.lineTo(R, ax); x.stroke();
  x.beginPath(); x.moveTo(X(0), 4); x.lineTo(X(0), Hb); x.stroke();
  x.fillStyle = window.__isDark() ? "#9ca3af" : "#6b7385"; x.font = "9px JetBrains Mono"; x.fillText("-4%", 0, ax + 3); x.fillText("+4%", R + 3, ax + 3);
  for (let v = -3; v <= 3; v++) if (v) { x.beginPath(); x.moveTo(X(v), ax - 3); x.lineTo(X(v), ax + 3); x.stroke(); }
  BEADS = [];
  const stack = {};
  const list = D.stocks.slice().sort((a, b) => Math.abs(FO(a)) - Math.abs(FO(b)));
  for (const s of list) {
    const bx = Math.round(X(FO(s)) / 6) * 6, k = stack[bx] = (stack[bx] || 0) + 1, up = FO(s) >= 0;
    const by = up ? ax - 6 - (k - 1) * 6 : ax + 6 + (k - 1) * 6;
    if (by < 2 || by > Hb - 2) continue;
    const m = matches(s);
    if (s.trail != null && Math.abs(s.trail - FO(s)) > .15 && (!H || m)) {
      const tx = X(s.trail), gr = x.createLinearGradient(tx, 0, bx, 0);
      gr.addColorStop(0, up ? "rgba(47,158,95,0)" : "rgba(214,69,93,0)"); gr.addColorStop(1, up ? "rgba(47,158,95,.35)" : "rgba(214,69,93,.35)");
      x.strokeStyle = gr; x.lineWidth = 3; x.beginPath(); x.moveTo(tx, by); x.lineTo(bx, by); x.stroke();
    }
    x.fillStyle = H && !m ? (up ? "rgba(47,158,95,.15)" : "rgba(214,69,93,.15)") : H && H.type === "stock" ? C.ink : up ? C.up : C.down;
    x.beginPath(); x.arc(bx, by, H && H.type === "stock" && m ? 4.5 : 2.6, 0, 7); x.fill();
    BEADS.push({s, x: bx, y: by});
    if (H && H.type === "stock" && m) { x.font = "700 10px JetBrains Mono"; x.fillStyle = C.ink; const t = `${s.sym} ${pc(FO(s))}`; x.fillText(t, Math.min(R - 90, bx - 30), up ? by - 8 : by + 16); }
  }
  // extremes circled, indices as dots, leading / lagging sector as diamonds
  const ext = [BY[D.bull[0]], BY[D.bear[0]]].filter(Boolean);
  ext.forEach(s => { const b = BEADS.find(q => q.s === s); if (b) { x.strokeStyle = s.side === "bull" ? C.up : C.down; x.lineWidth = 2; x.beginPath(); x.arc(b.x, b.y, 6, 0, 7); x.stroke(); } });
  ["NIFTY", "BANKNIFTY", "SENSEX"].forEach(k => { const i = D.indices[k]; if (i) { x.fillStyle = C.ink; x.beginPath(); x.arc(X(i.from_open), ax, 3, 0, 7); x.fill(); } });
  const real = D.sectors.filter(s => s.name !== "OTHERS" && s.n >= 3), lead = real[0], lag = real.at(-1);
  const dia = (s, el, txt, arrow) => {
    if (!s) return; const xx = X(s.pct);
    x.fillStyle = C.ink; x.beginPath(); x.moveTo(xx, ax - 5); x.lineTo(xx + 5, ax); x.lineTo(xx, ax + 5); x.lineTo(xx - 5, ax); x.fill();
    x.setLineDash([2, 2]); x.strokeStyle = "#9aa2b1"; x.beginPath(); x.moveTo(xx, ax - 6); x.lineTo(xx, 14); x.stroke(); x.setLineDash([]);
    el.style.left = Math.max(0, Math.min(W - 250, xx - 120)) + "px"; el.style.top = "0px";
    el.innerHTML = `${txt} <b>${esc(s.name)}</b> <span class="${s.pct >= 0 ? "up" : "down"}">${pc(s.pct)}</span> ${arrow}`;
  };
  dia(lag, $("lagl"), "LAGGING SECTOR", '<span class="down">↘</span>'); dia(lead, $("leadl"), '<span class="up">↗</span> LEADING SECTOR', "");
  $("counts").style.left = (W + 6) + "px";
}

// ---------- hover: one stock or one sector ----------
function setH(h, e) {
  const same = JSON.stringify(h) === JSON.stringify(H);
  H = h;
  if (!h) $("tip").style.display = "none";
  if (same) return;
  document.querySelectorAll(".tile[data-s]").forEach(t => { const s = BY[t.dataset.s]; t.classList.toggle("dim", !!h && !(s && matches(s))); t.classList.toggle("hl", !!h && h.type === "stock" && s && s.sym === h.key); });
  document.querySelectorAll(".chip").forEach(c => { c.classList.toggle("on", !!h && h.type === "sector" && c.dataset.sec === h.key); c.classList.toggle("dim", !!h && h.type === "sector" && c.dataset.sec !== h.key); });
  draw(); beads();
}
const TIP_CACHE = new Map(), CHART_CACHE = new Map();
let TIP_TIMER = null, TIP_ABORT = null, TIP_LAST_POS = {x: 0, y: 0};
function renderTip(s) {
  if (!s) return;
  const t = $("tip");
  const tEntry = TIP_CACHE.get(s.sym), cEntry = CHART_CACHE.get(s.sym);
  const d = cEntry ? cEntry.data : (tEntry ? tEntry.data : null);
  const vp = cEntry ? cEntry.vp : (d && d.poc != null ? {poc: d.poc, val: d.val, vah: d.vah, buyPct: d.buy_pct, deltaCr: d.delta_cr} : null);
  const r = (d && d.read) || s.read || {};
  const ltp = Number(s.ltp || (d && d.ltp) || 0);
  const vwapVal = d && d.vwap != null ? d.vwap : r.vwap;
  const vwap = vwapVal != null ? Number(vwapVal) : null;
  const vwPct = vwap && ltp ? ((ltp / vwap - 1) * 100) : null;
  const poc = vp && vp.poc ? Number(vp.poc) : null;
  const pocPct = poc && ltp ? ((ltp / poc - 1) * 100) : null;
  const buyPct = vp && vp.buyPct != null ? vp.buyPct : null;
  const deltaCr = vp && vp.deltaCr != null ? vp.deltaCr : null;
  const obData = d && d.order_book;
  const obImb = obData && obData.imbalance_pct != null ? Number(obData.imbalance_pct) : null;
  const checks = [
    vwPct != null ? (vwPct >= 0 ? 1 : -1) : 0,
    pocPct != null ? (pocPct >= 0 ? 1 : -1) : 0,
    buyPct != null ? (buyPct >= 52 ? 1 : buyPct <= 48 ? -1 : 0) : 0,
    deltaCr != null ? (deltaCr >= 0 ? 1 : -1) : 0,
    obImb != null ? (obImb > 0 ? 1 : obImb < 0 ? -1 : 0) : 0
  ];
  const avail = checks.filter(x => x !== 0).length;
  const bullN = checks.filter(x => x > 0).length;
  const bearN = checks.filter(x => x < 0).length;
  let sumTxt = "Loading 5-minute candles for VWAP, POC & volume split…";
  if (d) {
    const tail = obImb == null ? " One check could not be read from this source." : "";
    if (avail === 0) sumTxt = "Volume checks unavailable for this symbol. Order book could not be read.";
    else if (bullN >= bearN && bullN > 0) sumTxt = `${bullN} of ${avail} checks lean bullish.${tail}`;
    else sumTxt = `${bearN} of ${avail} checks lean bearish.${tail}`;
  }
  const dotCls = v => v > 0 ? "bull" : v < 0 ? "bear" : "unk";
  const obEstTag = obData && obData.estimated ? " (est.)" : "";
  const obDepthTxt = obImb == null
    ? "Unknown: no order-book depth from this source"
    : obImb > 0
      ? `+${obImb.toFixed(2)}% more bids than offers${obEstTag}`
      : obImb < 0
        ? `-${Math.abs(obImb).toFixed(2)}% more offers than bids${obEstTag}`
        : `Balanced (0.00% bid/offer diff)${obEstTag}`;
  const obDepthCls = obImb == null ? "muted" : obImb > 0 ? "up" : obImb < 0 ? "down" : "";
  const obList = (d && d.order_blocks) || (d && d.read && d.read.order_blocks) || (s.read && s.read.ob ? [s.read.ob] : []);
  const sideDir = s.side === "bull" ? 1 : -1;
  const sideObs = obList.filter(z => z && z.dir === sideDir);
  const obSideTxt = !d ? "Loading candles…" : sideObs.length
    ? `${sideObs.filter(z => !z.tested).length} untested · ${Number(sideObs[0].lo).toFixed(1)}–${Number(sideObs[0].hi).toFixed(1)}`
    : obList.length ? `${obList.length} opposite side` : "None open";
  const srcLabel = (d && d.source ? d.source : "live").toUpperCase() + " · est.";
  t.innerHTML = `<div class="tip-hd">
      <div><div class="tip-sec">${esc(s.sector || "EQUITY")}</div><div class="tip-sym">${esc(s.sym)}</div></div>
      <div class="tip-px"><div class="tip-ltp">${ltp.toLocaleString("en-IN", {minimumFractionDigits: 1, maximumFractionDigits: 2})}</div><div class="tip-pct ${s.pct >= 0 ? "up" : "down"}">${pc(s.pct)}</div></div>
    </div>
    <div class="tip-sum">${esc(sumTxt)}</div>
    <div class="tip-rows">
      <div class="tip-row"><span class="tip-k"><i class="tip-dot ${dotCls(checks[0])}"></i>Price vs VWAP</span><span class="tip-v ${vwPct == null ? "muted" : vwPct >= 0 ? "up" : "down"}">${vwPct != null ? `${pc(vwPct)} from VWAP` : "–"}</span></div>
      <div class="tip-row"><span class="tip-k"><i class="tip-dot ${dotCls(checks[1])}"></i>Price vs POC</span><span class="tip-v ${pocPct == null ? "muted" : pocPct >= 0 ? "up" : "down"}">${pocPct != null ? `${pc(pocPct)} from the busiest price` : "–"}</span></div>
      <div class="tip-row"><span class="tip-k"><i class="tip-dot ${dotCls(checks[2])}"></i>Buy share</span><span class="tip-v ${buyPct == null ? "muted" : buyPct >= 52 ? "up" : buyPct <= 48 ? "down" : ""}">${buyPct != null ? `${buyPct}% of volume was buying` : "–"}</span></div>
      <div class="tip-row"><span class="tip-k"><i class="tip-dot ${dotCls(checks[3])}"></i>Volume delta</span><span class="tip-v ${deltaCr == null ? "muted" : deltaCr >= 0 ? "up" : "down"}">${deltaCr != null ? `${deltaCr >= 0 ? "+" : "-"}₹${Math.abs(deltaCr).toFixed(1)} cr net` : "–"}</span></div>
      <div class="tip-row"><span class="tip-k"><i class="tip-dot ${dotCls(checks[4])}"></i>Order book</span><span class="tip-v ${obDepthCls}">${esc(obDepthTxt)}</span></div>
    </div>
    <div class="tip-ob">
      <div class="tip-obh">Order Block</div>
      <div class="tip-obrow"><span class="muted">On this side</span><b>${esc(obSideTxt)}</b></div>
      <div class="tip-obrow"><span class="muted">POC · VWAP</span><b>${poc != null ? poc.toLocaleString("en-IN", {minimumFractionDigits: 1, maximumFractionDigits: 1}) : "–"} · ${vwap != null ? vwap.toLocaleString("en-IN", {minimumFractionDigits: 1, maximumFractionDigits: 1}) : "–"}</b></div>
      <div class="tip-obrow"><span class="muted">Value area</span><b>${vp && vp.val != null ? `${Number(vp.val).toLocaleString("en-IN", {minimumFractionDigits: 1, maximumFractionDigits: 1})} – ${Number(vp.vah).toLocaleString("en-IN", {minimumFractionDigits: 1, maximumFractionDigits: 1})}` : "–"}</b></div>
    </div>
    <div class="tip-note">The buy and sell split is estimated from candles. For research and manual review only.</div>
    <div class="tip-foot"><span>Click for the chart</span><span class="tip-src">${esc(srcLabel)}</span></div>`;
}
function fetchTipData(sym) {
  const cEntry = CHART_CACHE.get(sym), tEntry = TIP_CACHE.get(sym);
  if ((cEntry && Date.now() - cEntry.ts < 45000) || (tEntry && Date.now() - tEntry.ts < 30000)) return;
  clearTimeout(TIP_TIMER);
  if (TIP_ABORT) { try { TIP_ABORT.abort(); } catch (e) {} TIP_ABORT = null; }
  TIP_TIMER = setTimeout(async () => {
    if (!H || H.type !== "stock" || H.key !== sym) return;
    TIP_ABORT = new AbortController();
    try {
      const res = await fetch(`/api/market-lab/sm/tip?sym=${encodeURIComponent(sym)}`, {signal: TIP_ABORT.signal});
      const d = await res.json();
      if (!d.error) {
        if (d.poc != null || d.vwap != null) TIP_CACHE.set(sym, {ts: Date.now(), data: d});
        if (H && H.type === "stock" && H.key === sym && $("tip").style.display === "block") renderTip(BY[sym]);
      }
    } catch (e) {}
  }, 45);
}
function tip(s, e) {
  if (!s) return;
  const t = $("tip"); t.style.display = "block";
  if (e) TIP_LAST_POS = {x: e.clientX, y: e.clientY};
  t.style.left = Math.min(innerWidth - 344, Math.max(8, TIP_LAST_POS.x + 16)) + "px";
  t.style.top = Math.min(innerHeight - 360, Math.max(8, TIP_LAST_POS.y + 12)) + "px";
  renderTip(s);
  fetchTipData(s.sym);
}
function nearestLine(mx, my) {
  let best = null, bd = 9;
  for (const [sym, pts] of Object.entries(PTS)) for (const p of pts) { if (Math.abs(p[0] - mx) > 7) continue; const d = Math.abs(p[1] - my); if (d < bd) { bd = d; best = sym; } }
  return best;
}
$("stage").addEventListener("mousemove", e => {
  if (e.target.closest(".tile") || e.target.closest(".chip")) return;
  const st = $("stage").getBoundingClientRect(), mx = e.clientX - st.left, my = e.clientY - st.top, g = G; if (!g) return;
  let sym = null;
  if (my < g.beadsH && mx < g.wfR) { let bd = 8; BEADS.forEach(b => { const d = Math.hypot(b.x - mx, b.y - my); if (d < bd) { bd = d; sym = b.s.sym; } }); }
  else if (mx >= g.wfL && mx <= g.wfR) { const r = ROWS.find(r => Math.abs(r.y - my) <= Math.max(2, r.h / 2)); sym = r && r.s.sym; }
  else if (mx < g.chartR && mx > g.L) sym = nearestLine(mx, my);
  if (sym) { setH({type: "stock", key: sym}); tip(BY[sym], e); } else if (H && H.type === "stock") setH(null);
});
$("stage").addEventListener("mouseleave", () => setH(null));
$("stage").addEventListener("click", e => { if (e.target.closest(".tile") || e.target.closest(".chip")) return; if (H && H.type === "stock") openChart(H.key); });

// ---------- data ----------
const SEEN = {};
function flash() {
  document.querySelectorAll("[data-k]").forEach(el => { const k = el.dataset.k, v = +el.dataset.v; if (k in SEEN && SEEN[k] !== v) { el.classList.remove("flash-up", "flash-down"); void el.offsetWidth; el.classList.add(v > SEEN[k] ? "flash-up" : "flash-down"); } SEEN[k] = v; });
}
function render() {
  if (!D || !D.stocks || !D.stocks.length) return;
  G = geometry(); BY = Object.fromEntries(D.stocks.map(s => [s.sym, s]));
  $("nb").textContent = D.bull.length; $("nr").textContent = D.bear.length;
  cards(); tiles(); chips(); flash();
  animate();
  PREV = Object.fromEntries(D.stocks.map(x => [x.sym, [x.from_open, x.disp]]));
  if (H && H.type === "stock") setH({...H});
}
async function load() {
  try {
    const full = Date.now() - LAST_FULL > 30000;
    const nd = await (await fetch(full ? "/api/market-lab/sm/live" : "/api/market-lab/sm/live?paths=0")).json();
    if (!nd.stocks || !nd.stocks.length) { $("live").innerHTML = "loading the tape (about a minute)…"; return; }
    if (full) { LAST_FULL = Date.now(); PATHS = Object.fromEntries(nd.stocks.map(s => [s.sym, s.path])); }
    const m = nowMin();
    nd.stocks.forEach(s => { const p = (PATHS[s.sym] = PATHS[s.sym] || []); if (p.length && p.at(-1)[0] >= m) p[p.length - 1] = [p.at(-1)[0], s.from_open]; else p.push([m, s.from_open]); s.path = p; });
    D = nd;
    $("live").innerHTML = (D.market === "open" ? '<span class="dot"></span>LIVE · ' : `MARKET ${esc(D.market).toUpperCase()} · `) + new Date(D.time).toLocaleTimeString("en-GB", {timeZone: "Asia/Kolkata"}) + (D.errors ? ' <span class="down">· retrying</span>' : "");
    if (!document.querySelector("#modal[style*=flex]") && AT == null) render();
  } catch (e) { $("live").textContent = "server not reachable"; }
}
// ---------- the 40 stocks in the tiles: one slow light travels each thread from 09:15 to now, then on along its connector into its tile ----------
const FX = {t0: performance.now(), last: 0};
function fxPoint(pts, f) {
  const i = Math.min(pts.length - 2, Math.max(0, Math.floor(f))), t = Math.min(1, Math.max(0, f - i));
  return [pts[i][0] + (pts[i + 1][0] - pts[i][0]) * t, pts[i][1] + (pts[i + 1][1] - pts[i][1]) * t];
}
function bez(c, t) {                    // a point on a connector's curve
  const u = 1 - t;
  return [u * u * u * c.sx + 3 * u * u * t * c.cx + 3 * u * t * t * c.cx + t * t * t * c.tx, u * u * u * c.sy + 3 * u * u * t * c.sy + 3 * u * t * t * c.ty + t * t * t * c.ty];
}
function fxLoop(now) {
  requestAnimationFrame(fxLoop);
  if (document.hidden || !D || !G || now - FX.last < 66) return;          // ~15 frames a second is enough for a slow dot
  FX.last = now;
  const g = G, cv = $("fx"), dpr = Math.min(2, devicePixelRatio || 1), W = g.W, Hh = g.Hs;
  if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(Hh * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(Hh * dpr); cv.style.width = W + "px"; cv.style.height = Hh + "px"; }
  const x = cv.getContext("2d"); x.setTransform(dpr, 0, 0, dpr, 0, 0); x.clearRect(0, 0, W, Hh);
  if (document.querySelector("#modal[style*=flex]")) return;
  const T = (now - FX.t0) / 1000 * .18;                      // slow, calm motion
  const dot = (p, rgb) => { x.fillStyle = `rgba(${rgb},.20)`; x.beginPath(); x.arc(p[0], p[1], 5, 0, 7); x.fill(); x.fillStyle = `rgb(${rgb})`; x.beginPath(); x.arc(p[0], p[1], 2.2, 0, 7); x.fill(); };
  // each light spends 4 time units on the thread, then 1 on the connector; ranks are staggered
  const phase = rank => (T / 4 + rank * .05) % 1.25;
  const seen = new Set();
  for (const c of CONN) {
    const s = BY[c.sym], pts = PTS[c.sym];
    if (!s || !pts || pts.length < 2 || (H && !matches(s))) continue;
    seen.add(c.sym);
    const rgb = c.side === "bull" ? "22,163,74" : "220,38,38", f = phase(c.rank);
    dot(f < 1 ? fxPoint(pts, f * (pts.length - 1)) : bez(c, (f - 1) / .25), rgb);
  }
  // also animate visible/filtered threads when a sector/side filter or hover is active so no bubble stays stuck
  if (hasFilter() || CONN.length < 40) {
    let idx = 0;
    for (const [sym, pts] of Object.entries(PTS)) {
      if (seen.has(sym) || pts.length < 2) continue;
      const s = BY[sym];
      if (!s || !matches(s)) continue;
      const rgb = s.side === "bull" ? "22,163,74" : "220,38,38";
      const f = (T / 4 + (idx++ * 0.07)) % 1.0;
      dot(fxPoint(pts, f * (pts.length - 1)), rgb);
      if (idx >= 30) break;
    }
  }
  // subtle live pulse on top bull & bear beads so active extremes never look frozen
  const pulse = 0.5 + 0.5 * Math.sin(now / 360);
  [BY[D.bull[0]], BY[D.bear[0]]].filter(Boolean).forEach(s => {
    const b = BEADS.find(q => q.s === s);
    if (!b) return;
    const rgb = s.side === "bull" ? "22,163,74" : "220,38,38";
    x.strokeStyle = `rgba(${rgb},${(0.18 + 0.45 * pulse).toFixed(2)})`;
    x.lineWidth = 1.5;
    x.beginPath(); x.arc(b.x, b.y, 5.5 + 3.5 * pulse, 0, 7); x.stroke();
  });
}
requestAnimationFrame(fxLoop);

// ---------- real-time: Angel One ticks every 250 ms move prices, ranks, sectors and the open chart ----------
let RTD = false;
window.addEventListener("rt", e => {
  const ch = e.detail;
  if (D && D.stocks) {
    const m = nowMin();
    for (const s of D.stocks) {
      const k = ch[s.sym]; if (!k || !k.ltp || !k.prev || !k.open) continue;
      const fo = (k.ltp / k.open - 1) * 100, scale = s.from_open ? s.disp / s.from_open : .5;
      s.ltp = +k.ltp.toFixed(2); s.pct = +((k.ltp / k.prev - 1) * 100).toFixed(2); s.disp = +(fo * (isFinite(scale) ? scale : .5)).toFixed(2); s.from_open = +fo.toFixed(2);
      const p = s.path; if (p && p.length && m >= 0) { if (p.at(-1)[0] >= m) p[p.length - 1] = [p.at(-1)[0], s.from_open]; else p.push([m, s.from_open]); }
      RTD = true;
    }
    for (const key of Object.keys(D.indices || {})) {
      const k = ch[key], i = D.indices[key]; if (!k || !k.ltp || !k.prev) continue;
      i.ltp = +k.ltp.toFixed(2); i.pct = +((k.ltp / k.prev - 1) * 100).toFixed(2); if (k.open) i.from_open = +((k.ltp / k.open - 1) * 100).toFixed(2); RTD = true;
    }
  }
  if (MSYM && ch[MSYM] && $("modal").style.display === "flex") candleTick(ch[MSYM].ltp, Date.now() / 1000, ch[MSYM].prev);
});
function relist() {
  const bull = D.stocks.filter(s => s.from_open > 0).sort((a, b) => b.disp - a.disp), bear = D.stocks.filter(s => s.from_open <= 0).sort((a, b) => a.disp - b.disp);
  bull.forEach((s, i) => { s.side = "bull"; s.rank = i + 1; }); bear.forEach((s, i) => { s.side = "bear"; s.rank = i + 1; });
  D.bull = bull.map(s => s.sym); D.bear = bear.map(s => s.sym);
  const by = {}; D.stocks.forEach(s => (by[s.sector] = by[s.sector] || []).push(s));
  D.sectors = Object.entries(by).map(([name, v]) => ({name, pct: +(v.reduce((a, s) => a + s.pct, 0) / v.length).toFixed(2), up: v.filter(s => s.pct > 0).length, down: v.filter(s => s.pct < 0).length, n: v.length})).sort((a, b) => b.pct - a.pct);
}
// a tick only changes numbers: rebuild the tiles only when the top-20 line-up changes, otherwise patch them in place
let SIG = "";
function fastRender() {
  G = geometry(); BY = Object.fromEntries(D.stocks.map(s => [s.sym, s]));
  const sig = D.bull.slice(0, 20).join() + "|" + D.bear.slice(0, 20).join();
  if (sig !== SIG) { SIG = sig; render(); return; }
  $("nb").textContent = D.bull.length; $("nr").textContent = D.bear.length;
  cards(); chips();
  document.querySelectorAll(".tile[data-s]").forEach(t => {
    const s = BY[t.dataset.s]; if (!s) return;
    t.dataset.v = s.ltp;
    const sp = t.querySelector(".lab > span.up:not(.stars), .lab > span.down:not(.stars)");
    if (sp) { sp.textContent = pc(s.pct); sp.className = s.pct >= 0 ? "up" : "down"; }
    const px = t.querySelector(".px"); if (px) px.textContent = s.ltp.toLocaleString("en-IN", {minimumFractionDigits: 2});
  });
  flash(); ANIM.from = {}; draw(); beads();          // ticks arrive 4x a second: one redraw each, no tween in between
  PREV = Object.fromEntries(D.stocks.map(x => [x.sym, [x.from_open, x.disp]]));
  if (H && H.type === "stock") setH({...H});
}
setInterval(() => { if (!RTD || !D) return; RTD = false; relist(); if (!document.querySelector("#modal[style*=flex]")) fastRender(); }, 250);
new ResizeObserver(() => render()).observe($("stage"));
load();     // the page's #hash belongs to the Sector Map below
setInterval(load, 4000);

// ---------- pop-up chart with the smart-money layers, live last candle ----------
let MC, MS, MV, MTS, MD = null, MTF = "5m", MSYM = null, MQ = null, MVP = null, MPIV = null;
let MCTYPE = localStorage.getItem("ml_chart_type") === "ha" ? "ha" : "normal", MHA = [];
function toHA(candles) {
  if (!candles || !candles.length) return [];
  const out = [];
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    const hc = (c.open + c.high + c.low + c.close) / 4;
    const ho = i === 0 ? (c.open + c.close) / 2 : (out[i - 1].open + out[i - 1].close) / 2;
    out.push({time: c.time, open: ho, high: Math.max(c.high, ho, hc), low: Math.min(c.low, ho, hc), close: hc});
  }
  return out;
}
function applySeriesData() {
  if (!MS || !MD || !MD.candles) return;
  if (MCTYPE === "ha") { MHA = toHA(MD.candles); MS.setData(MHA); }
  else { MHA = []; MS.setData(MD.candles.map(({volume, ...c}) => c)); }
}
const LAY = {ob: true, fvg: true, structure: true, liquidity: true, vwap: true, vp: true, pivot: true};
function calcVP(candles) {
  if (!candles || !candles.length) return null;
  const slice = candles.slice(-120);
  let lo = Infinity, hi = -Infinity, buyV = 0, sellV = 0, totV = 0;
  for (const c of slice) {
    if (c.low < lo) lo = c.low;
    if (c.high > hi) hi = c.high;
    const v = Number(c.volume) || 0;
    totV += v;
    if (c.close >= c.open) buyV += v; else sellV += v;
  }
  if (!(hi > lo)) return null;
  const nBins = 28, step = (hi - lo) / nBins;
  const bins = Array.from({length: nBins}, (_, i) => ({lo: lo + i * step, hi: lo + (i + 1) * step, mid: lo + (i + 0.5) * step, buy: 0, sell: 0, tot: 0}));
  for (const c of slice) {
    const v = Number(c.volume) || 0;
    const idx = Math.max(0, Math.min(nBins - 1, Math.floor(((c.close - lo) / (hi - lo)) * nBins)));
    if (c.close >= c.open) bins[idx].buy += v; else bins[idx].sell += v;
    bins[idx].tot += v;
  }
  let pocIdx = 0;
  for (let i = 1; i < nBins; i++) if (bins[i].tot > bins[pocIdx].tot) pocIdx = i;
  const maxBin = Math.max(1, bins[pocIdx].tot);
  let vaVol = bins[pocIdx].tot, l = pocIdx, r = pocIdx;
  while (totV > 0 && vaVol < totV * 0.7 && (l > 0 || r < nBins - 1)) {
    const lv = l > 0 ? bins[l - 1].tot : -1, rv = r < nBins - 1 ? bins[r + 1].tot : -1;
    if (lv >= rv && l > 0) { l--; vaVol += lv; } else if (r < nBins - 1) { r++; vaVol += rv; } else break;
  }
  const lastC = slice.at(-1).close;
  const buyPct = totV > 0 ? Math.round((buyV / totV) * 100) : 50;
  const deltaV = buyV - sellV;
  const deltaCr = (deltaV * lastC) / 1e7;
  return {bins, maxBin, poc: bins[pocIdx].mid, val: bins[l].lo, vah: bins[r].hi, buyPct, deltaCr};
}
function modalStockList() {
  if (!D) return [];
  if (SIDE_FILTER === "bull") return sortedSideList("bull");
  if (SIDE_FILTER === "bear") return sortedSideList("bear");
  return [...sortedSideList("bull"), ...sortedSideList("bear")];
}
function updateModalPos() {
  const el = $("mpos");
  if (!el) return;
  const list = modalStockList();
  const idx = list.indexOf(MSYM);
  el.textContent = idx >= 0 ? `${idx + 1} of ${list.length}` : `${list.length || "–"}`;
}
function stepChart(delta) {
  const list = modalStockList();
  if (!list.length) return;
  const cur = list.indexOf(MSYM);
  const next = cur >= 0 ? (cur + delta + list.length) % list.length : 0;
  MSYM = list[next];
  MTF = isIdx(MSYM) ? "5m" : MTF;
  loadChart();
}
function openChart(sym, preferredTf, preferredStrat) {
  MSYM = sym;
  MTF = preferredTf || "15m";
  if (preferredStrat) { TSTRAT = preferredStrat; LAY.trades = true; }
  $("modal").style.display = "flex";
  $("tip").style.display = "none";
  loadChart();
  clearInterval(MQ);
  MQ = setInterval(liveCandle, 3000);
}
function closeChart() { $("modal").style.display = "none"; clearInterval(MQ); render(); }
$("mx").onclick = closeChart; $("modal").onclick = e => { if (e.target.id === "modal") closeChart(); };
if ($("mprev")) $("mprev").onclick = () => stepChart(-1);
if ($("mnext")) $("mnext").onclick = () => stepChart(1);
addEventListener("keydown", e => {
  if (e.key === "Escape") closeChart();
  else if ($("modal").style.display === "flex" && e.key === "ArrowLeft") stepChart(-1);
  else if ($("modal").style.display === "flex" && e.key === "ArrowRight") stepChart(1);
});
function bar() {
  const tfLabels = {"1m": "1-MINUTE", "3m": "3-MINUTE", "5m": "5-MINUTE", "15m": "15-MINUTE", "60m": "1-HOUR", "1d": "DAILY"};
  if ($("mctitle")) $("mctitle").textContent = `ORDER BLOCKS · ${tfLabels[MTF] || MTF.toUpperCase()} CANDLES · ${MTF === "1d" ? "DAILY" : "TODAY"}`;
  $("mtfs").innerHTML = [["1m", "1m"], ["3m", "3m"], ["5m", "5m"], ["15m", "15m"], ["60m", "1h"], ["1d", "D"]].map(([k, l]) => `<button data-tf="${k}" class="${k === MTF ? "on" : ""}">${l}</button>`).join(" ");
  if ($("mctype")) {
    $("mctype").querySelectorAll("button[data-ct]").forEach(b => b.classList.toggle("on", b.dataset.ct === MCTYPE));
  }
  $("mlay").innerHTML = [["ob", "Order block"], ["fvg", "FVG"], ["structure", "Structure"], ["liquidity", "Liquidity"], ["pivot", "Pivot S1/R1"], ["vwap", "VWAP"], ["vp", "Volume Profile"], ["trades", "Trades"]].map(([k, l]) => `<button data-l="${k}" class="${LAY[k] ? "on" : ""}">${l}</button>`).join(" ");
  if ($("mlegend")) {
    $("mlegend").innerHTML = [
      ["ob", "BULLISH ZONE", "#22c55e"],
      ["ob", "BEARISH ZONE", "#ef4444"],
      ["pivot", "PIVOT / S1", "#22c55e"],
      ["vp", "POC", "#38bdf8"],
      ["vwap", "VWAP", "#6366f1"],
      ["vp", "VALUE AREA", "#94a3b8"]
    ].map(([k, lbl, col]) => `<span class="leg-i ${LAY[k] ? "on" : ""}" data-l="${k}"><i class="leg-sw" style="background:${col}"></i>${lbl}</span>`).join("");
  }
}
if ($("mlegend")) $("mlegend").onclick = e => { const it = e.target.closest("[data-l]"); if (!it) return; const k = it.dataset.l; LAY[k] = !LAY[k]; bar(); layers(); };
if ($("mzoomin")) $("mzoomin").onclick = () => {
  if (!MC) return;
  const r = MC.timeScale().getVisibleLogicalRange();
  if (!r) return;
  const span = Math.max(12, (r.to - r.from) * 0.7);
  const mid = (r.from + r.to) / 2;
  MC.timeScale().setVisibleLogicalRange({from: mid - span / 2, to: mid + span / 2});
};
if ($("mzoomout")) $("mzoomout").onclick = () => {
  if (!MC || !MD || !MD.candles) return;
  const r = MC.timeScale().getVisibleLogicalRange();
  if (!r) return;
  const span = Math.min(MD.candles.length + 20, (r.to - r.from) * 1.35);
  const mid = (r.from + r.to) / 2;
  MC.timeScale().setVisibleLogicalRange({from: mid - span / 2, to: mid + span / 2});
};
if ($("mreset")) $("mreset").onclick = () => {
  if (!MD || !MD.candles || !MC) return;
  const n = MD.candles.length;
  MC.timeScale().setVisibleLogicalRange({from: Math.max(0, n - ({"1m": 220, "3m": 180, "5m": 150, "15m": 130, "60m": 120, "1d": 200}[MTF] || 150)), to: n + 6});
};
if ($("mcw")) $("mcw").ondblclick = () => { if ($("mreset")) $("mreset").click(); };
$("mtfs").onclick = e => { if (e.target.dataset.tf) { MTF = e.target.dataset.tf; loadChart(); } };
if ($("mctype")) $("mctype").onclick = e => { const ct = e.target.dataset.ct; if (ct && ct !== MCTYPE) { MCTYPE = ct; localStorage.setItem("ml_chart_type", ct); bar(); applySeriesData(); } };
$("mlay").onclick = e => { const k = e.target.dataset.l; if (k) { LAY[k] = !LAY[k]; bar(); layers(); if (k === "trades") tload(); } };
async function loadChart() {
  bar();
  updateModalPos();
  const s = BY[MSYM], ix = D && D.indices[MSYM];
  $("mname").textContent = MSYM;
  $("msub").textContent = s ? `${s.sector} · ${s.side === "bull" ? "BULLISH" : "BEARISH"} #${s.rank} OF ${s.side === "bull" ? D.bull.length : D.bear.length}` : ix ? "INDEX" : "";
  $("mbox").style.borderLeftColor = (s ? s.pct : ix ? ix.pct : 0) >= 0 ? "var(--up)" : "var(--down)";
  $("mlv").innerHTML = '<div class="muted">Loading…</div>';
  let d = null;
  const cached = MTF === "5m" ? CHART_CACHE.get(MSYM) : null;
  if (cached && Date.now() - cached.ts < 15000) d = cached.data;
  else {
    d = await (await fetch(`/api/market-lab/sm/chart?sym=${encodeURIComponent(MSYM)}&tf=${MTF}`)).json();
    if (!d.error && d.candles && MTF === "5m") CHART_CACHE.set(MSYM, {ts: Date.now(), data: d, vp: calcVP(d.candles)});
  }
  if (d.error) { $("mlv").innerHTML = `<div class="down">${esc(d.error)}</div>`; return; }
  MD = d;
  MVP = calcVP(d.candles);
  const r = d.read || {}, lq = r.liquidity || {};
  MPIV = (lq.pdh != null && lq.pdl != null && lq.pdc != null)
    ? (() => { const p = (lq.pdh + lq.pdl + lq.pdc) / 3; return {p, s1: 2 * p - lq.pdh, r1: 2 * p - lq.pdl}; })()
    : null;
  const ltp = Number(d.ltp || (d.candles.at(-1) || {}).close || 0);
  const vwap = r.vwap != null ? Number(r.vwap) : null;
  const vwPct = vwap && ltp ? ((ltp / vwap - 1) * 100) : null;
  const pocPct = MVP && MVP.poc && ltp ? ((ltp / MVP.poc - 1) * 100) : null;
  if ($("mstats")) {
    const mdot = ok => ok == null ? "" : ok ? "bull" : "bear";
    $("mstats").innerHTML = [
      vwPct != null ? `<span><i class="mdot ${mdot(vwPct >= 0)}"></i><span class="muted">Price vs VWAP:</span> <b class="${vwPct >= 0 ? "up" : "down"}">${pc(vwPct)} from VWAP</b></span>` : "",
      pocPct != null ? `<span><i class="mdot ${mdot(pocPct >= 0)}"></i><span class="muted">Price vs POC:</span> <b class="${pocPct >= 0 ? "up" : "down"}">${pc(pocPct)} from the busiest price</b></span>` : "",
      MVP ? `<span><i class="mdot ${mdot(MVP.buyPct >= 52 ? true : MVP.buyPct <= 48 ? false : null)}"></i><span class="muted">Buy share:</span> <b>${MVP.buyPct}% of volume was buying</b></span>` : "",
      MVP ? `<span><i class="mdot ${mdot(MVP.deltaCr >= 0)}"></i><span class="muted">Volume delta:</span> <b class="${MVP.deltaCr >= 0 ? "up" : "down"}">${MVP.deltaCr >= 0 ? "+" : "-"}₹${Math.abs(MVP.deltaCr).toFixed(1)} cr net</b></span>` : "",
      `<span><i class="mdot"></i><span class="muted">Order book:</span> <b class="muted">Unknown</b></span>`
    ].filter(Boolean).join("");
  }
  if ($("mcards")) {
    const obs = r.order_blocks || [];
    const bullOb = obs.filter(z => z.dir > 0).length, bearOb = obs.filter(z => z.dir < 0).length;
    const untestedOb = obs.filter(z => !z.tested).length;
    $("mcards").innerHTML = [
      `<div class="mcard"><div class="mk">POC · VWAP</div><div class="mv">${MVP ? MVP.poc.toFixed(1) : "–"} · ${vwap != null ? vwap.toFixed(1) : "–"}</div><div class="ms">${pocPct != null ? `${pc(pocPct)} vs POC` : "Volume point of control"}</div></div>`,
      `<div class="mcard"><div class="mk">Order Blocks</div><div class="mv">${untestedOb} untested</div><div class="ms">${bullOb} bullish · ${bearOb} bearish</div></div>`,
      `<div class="mcard"><div class="mk">Pivot S1 · R1</div><div class="mv">${MPIV ? `${MPIV.s1.toFixed(1)} · ${MPIV.r1.toFixed(1)}` : "–"}</div><div class="ms">${lq.pdh != null ? `PDH ${lq.pdh.toFixed(1)} · PDL ${lq.pdl.toFixed(1)}` : "Daily pivot levels"}</div></div>`,
      `<div class="mcard"><div class="mk">Buy Share</div><div class="mv">${MVP ? `${MVP.buyPct}%` : "–"}</div><div class="ms">Estimated from candles</div></div>`,
      `<div class="mcard"><div class="mk">Volume Delta</div><div class="mv ${MVP && MVP.deltaCr >= 0 ? "up" : "down"}">${MVP ? `${MVP.deltaCr >= 0 ? "+" : "-"}₹${Math.abs(MVP.deltaCr).toFixed(1)} cr` : "–"}</div><div class="ms">Net buying vs selling</div></div>`,
      `<div class="mcard"><div class="mk">Value Area</div><div class="mv">${MVP ? `${MVP.val.toFixed(1)} – ${MVP.vah.toFixed(1)}` : "–"}</div><div class="ms">70% volume range</div></div>`
    ].join("");
  }
  if (!MC) {
    const isDark = document.documentElement.classList.contains("dark");
    MC = LightweightCharts.createChart($("mc"), {layout: {attributionLogo: false, background: {color: isDark ? "#111116" : "#ffffff"}, textColor: isDark ? "#a1a1aa" : "#6b7385", fontFamily: "JetBrains Mono", fontSize: 11},
      grid: {vertLines: {color: isDark ? "#1f1f27" : "#f1f3f6"}, horzLines: {color: isDark ? "#1f1f27" : "#f1f3f6"}}, timeScale: {timeVisible: true, borderColor: isDark ? "#27272a" : "#d9dee6", rightOffset: 6},
      rightPriceScale: {borderColor: isDark ? "#27272a" : "#d9dee6"}, crosshair: {mode: 0},
      localization: {timeFormatter: t => new Date(t * 1000).toLocaleString("en-IN", {timeZone: "Asia/Kolkata", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit"})}});
    MS = MC.addCandlestickSeries({upColor: "#2f9e5f", downColor: "#d6455d", borderVisible: false, wickUpColor: "#2f9e5f", wickDownColor: "#d6455d"});
    MV = MC.addLineSeries({color: "#6366f1", lineWidth: 2, lineStyle: 0, priceLineVisible: false, lastValueVisible: false});
    MTS = MC.addLineSeries({color: "#f59e0b", lineWidth: 2, lineStyle: 0, priceLineVisible: false, lastValueVisible: true, title: "SP BOT"});
    MC.subscribeCrosshairMove(param => {
      const el = $("mohlc");
      if (!el) return;
      if (!param || !param.time || !param.seriesData) { el.style.display = "none"; return; }
      const bar = param.seriesData.get(MS);
      if (!bar) { el.style.display = "none"; return; }
      const ts = new Date(param.time * 1000).toLocaleString("en-IN", {timeZone: "Asia/Kolkata", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit"});
      el.textContent = `${ts}   O ${bar.open.toFixed(1)}  H ${bar.high.toFixed(1)}  L ${bar.low.toFixed(1)}  C ${bar.close.toFixed(1)}`;
      el.style.display = "block";
    });
    new ResizeObserver(() => MC.applyOptions({width: $("mc").clientWidth, height: $("mc").clientHeight})).observe($("mc"));
    requestAnimationFrame(over);
  }
  TR = null; SMK = []; MS.setMarkers([]);
  applySeriesData();
  MS.priceScale().applyOptions({autoScale: true}); MC.priceScale("right").applyOptions({autoScale: true});
  const n = d.candles.length; MC.timeScale().setVisibleLogicalRange({from: Math.max(0, n - ({"1m": 220, "3m": 180, "5m": 150, "15m": 130, "60m": 120, "1d": 200}[MTF] || 150)), to: n + 6});
  price(d.ltp, d.prev); layers(); levels(); tload(); rload();
}
function price(ltp, prev) { if (ltp == null) return; const p = prev ? (ltp / prev - 1) * 100 : null; $("mprice").innerHTML = `₹${Number(ltp).toLocaleString("en-IN", {minimumFractionDigits: 2})} · <span class="${p >= 0 ? "up" : "down"}">${pc(p)}</span>`; }
function candleTick(ltp, time, prev) { liveCandle({ltp, time, prev}); }
async function liveCandle(given) {
  if (!MD || !MD.candles.length) return;
  if (!given && window.RT && RT[MSYM]) return;          // the real-time stream is driving this chart
  try {
    const q = given || await (await fetch(`/api/market-lab/sm/quote?sym=${encodeURIComponent(MSYM)}`)).json(); if (!q.ltp) return;
    const last = MD.candles.at(-1);
    let t;
    if (MTF === "1d") { const day = s => new Date(s * 1000).toLocaleDateString("en-CA", {timeZone: "Asia/Kolkata"}); t = day(q.time) === day(last.time) ? last.time : Date.parse(day(q.time) + "T03:45:00Z") / 1000; }
    else { const sec = {"1m": 60, "3m": 180, "5m": 300, "15m": 900, "60m": 3600}[MTF] || 300, off = 13500 % sec; t = Math.floor((q.time - off) / sec) * sec + off; }
    if (t > last.time) MD.candles.push({time: t, open: q.ltp, high: q.ltp, low: q.ltp, close: q.ltp});
    else { last.high = Math.max(last.high, q.ltp); last.low = Math.min(last.low, q.ltp); last.close = q.ltp; }
    const c = MD.candles.at(-1);
    if (MCTYPE === "ha") {
      if (MHA.length !== MD.candles.length) MHA = toHA(MD.candles);
      const prevHa = MHA.length >= 2 ? MHA[MHA.length - 2] : null;
      const hc = (c.open + c.high + c.low + c.close) / 4;
      const ho = prevHa ? (prevHa.open + prevHa.close) / 2 : (c.open + c.close) / 2;
      const haBar = {time: c.time, open: ho, high: Math.max(c.high, ho, hc), low: Math.min(c.low, ho, hc), close: hc};
      MHA[MHA.length - 1] = haBar;
      MS.update(haBar);
    } else {
      MS.update({time: c.time, open: c.open, high: c.high, low: c.low, close: c.close});
    }
    MD.ltp = q.ltp; price(q.ltp, q.prev);
  } catch (e) {}
}
let PL = [];
function layers() {
  const r = MD.read || {}, ch = r.chart || {};
  MV.setData(LAY.vwap ? (ch.vwap || []) : []);
  SMK = (LAY.structure ? (ch.events || []).map(e => ({time: e.time, position: e.dir === "bull" ? "belowBar" : "aboveBar", color: e.dir === "bull" ? "#2f9e5f" : "#d6455d", shape: e.dir === "bull" ? "arrowUp" : "arrowDown", text: e.type})) : []); tmarks();
  PL.forEach(l => MS.removePriceLine(l)); PL = [];
  const lq = r.liquidity || {};
  if (LAY.liquidity) [["pdh", "PDH", "#c05621"], ["pdl", "PDL", "#c05621"], ["or_hi", "ORH", "#6b7385"], ["or_lo", "ORL", "#6b7385"]].forEach(([k, t, c]) => { if (lq[k] != null) PL.push(MS.createPriceLine({price: lq[k], color: c, lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: t})); });
  if (LAY.pivot && MPIV) {
    PL.push(MS.createPriceLine({price: MPIV.s1, color: "rgba(34,197,94,0.65)", lineWidth: 1, lineStyle: 3, axisLabelVisible: false, title: ""}));
    PL.push(MS.createPriceLine({price: MPIV.r1, color: "rgba(239,68,68,0.65)", lineWidth: 1, lineStyle: 3, axisLabelVisible: false, title: ""}));
  }
  if (LAY.vp && MVP) {
    PL.push(MS.createPriceLine({price: MVP.poc, color: "#0ea5e9", lineWidth: 1, lineStyle: 0, axisLabelVisible: true, title: "POC"}));
    PL.push(MS.createPriceLine({price: MVP.vah, color: "rgba(148,163,184,0.45)", lineWidth: 1, lineStyle: 3, axisLabelVisible: false, title: "VAH"}));
    PL.push(MS.createPriceLine({price: MVP.val, color: "rgba(148,163,184,0.45)", lineWidth: 1, lineStyle: 3, axisLabelVisible: false, title: "VAL"}));
  }
}
function drawPill(x, y, text, bg, border, fg) {
  x.save();
  x.font = "700 10px JetBrains Mono,monospace";
  const tw = x.measureText(text).width, pw = tw + 12, ph = 17, py = y - ph / 2;
  x.fillStyle = bg; x.strokeStyle = border; x.lineWidth = 1;
  x.beginPath(); x.roundRect(10, py, pw, ph, 4); x.fill(); x.stroke();
  x.fillStyle = fg; x.textBaseline = "middle"; x.fillText(text, 16, y + 0.5);
  x.restore();
}
function over() {
  const cv = $("mo"), w = $("mcw"), dpr = devicePixelRatio || 1, W = w.clientWidth, Hh = w.clientHeight;
  if (cv.width !== W * dpr || cv.height !== Hh * dpr) { cv.width = W * dpr; cv.height = Hh * dpr; cv.style.width = W + "px"; cv.style.height = Hh + "px"; }
  const x = cv.getContext("2d"); x.setTransform(dpr, 0, 0, dpr, 0, 0); x.clearRect(0, 0, W, Hh);
  if (MD && $("modal").style.display === "flex") {
    const ch = (MD.read || {}).chart || {}, pw = MC.timeScale().width(), isDark = document.documentElement.classList.contains("dark");
    x.save(); x.beginPath(); x.rect(0, 0, pw, Hh - 26); x.clip();
    if (LAY.vp && MVP) {
      const yVah = MS.priceToCoordinate(MVP.vah), yVal = MS.priceToCoordinate(MVP.val);
      if (yVah != null && yVal != null) {
        x.fillStyle = isDark ? "rgba(148,163,184,0.06)" : "rgba(148,163,184,0.09)";
        x.fillRect(0, Math.min(yVah, yVal), pw, Math.abs(yVal - yVah));
      }
      const vpW = Math.min(96, pw * 0.14);
      MVP.bins.forEach(b => {
        const y1 = MS.priceToCoordinate(b.hi), y2 = MS.priceToCoordinate(b.lo);
        if (y1 == null || y2 == null) return;
        const bh = Math.max(1.5, Math.abs(y2 - y1) - 1);
        const bw = (b.tot / MVP.maxBin) * vpW;
        const buyW = b.tot > 0 ? (b.buy / b.tot) * bw : bw * 0.5;
        const isPoc = Math.abs(b.mid - MVP.poc) < 1e-6;
        x.fillStyle = isPoc ? "rgba(56,189,248,0.50)" : "rgba(47,158,95,.32)";
        x.fillRect(pw - bw, Math.min(y1, y2), buyW, bh);
        x.fillStyle = isPoc ? "rgba(56,189,248,0.34)" : "rgba(214,69,93,.32)";
        x.fillRect(pw - bw + buyW, Math.min(y1, y2), bw - buyW, bh);
      });
    }
    const zone = (z, fill, stroke, label, isOb) => {
      let a = MC.timeScale().timeToCoordinate(z.time); if (a == null) a = 0;
      const y1 = MS.priceToCoordinate(z.hi), y2 = MS.priceToCoordinate(z.lo);
      if (y1 == null || y2 == null) return;
      const top = Math.min(y1, y2), h = Math.max(2, Math.abs(y2 - y1));
      x.save();
      x.fillStyle = fill; x.fillRect(a, top, pw - a, h);
      x.strokeStyle = stroke; x.lineWidth = 1;
      if (isOb) x.setLineDash([4, 3]);
      x.strokeRect(a + .5, top + .5, pw - a, h);
      x.setLineDash([]);
      // Pill label above zone
      x.font = "700 10px JetBrains Mono,monospace";
      const lx = Math.max(8, a + 4), tw = x.measureText(label).width;
      const ly = Math.max(18, top - 4);
      x.fillStyle = isDark ? "rgba(17,17,22,0.88)" : "rgba(255,255,255,0.92)";
      x.beginPath(); x.roundRect(lx - 4, ly - 12, tw + 8, 15, 4); x.fill();
      x.strokeStyle = stroke; x.stroke();
      x.fillStyle = stroke; x.fillText(label, lx, ly - 1.5);
      // Origin marker circle + triangle for OB
      if (isOb && a > 0) {
        const cy = z.dir > 0 ? top + h / 2 : top + h / 2;
        x.fillStyle = stroke; x.beginPath(); x.arc(a, cy, 7, 0, Math.PI * 2); x.fill();
        x.fillStyle = "#fff"; x.beginPath();
        if (z.dir > 0) { x.moveTo(a, cy - 3.5); x.lineTo(a - 3.5, cy + 2.5); x.lineTo(a + 3.5, cy + 2.5); }
        else { x.moveTo(a, cy + 3.5); x.lineTo(a - 3.5, cy - 2.5); x.lineTo(a + 3.5, cy - 2.5); }
        x.closePath(); x.fill();
      }
      x.restore();
    };
    if (LAY.ob) (ch.obs || []).forEach(z => {
      const tag = z.dir > 0 ? "Bullish OB" : "Bearish OB";
      const mit = z.tested ? " · mitigated" : "";
      zone(z, z.dir > 0 ? "rgba(34,197,94,.13)" : "rgba(239,68,68,.13)", z.dir > 0 ? "#22c55e" : "#ef4444", `${tag} ${Number(z.lo).toFixed(1)}–${Number(z.hi).toFixed(1)}${mit}`, true);
    });
    if (LAY.fvg) (ch.fvgs || []).forEach(z => zone(z, "rgba(124,92,230,.12)", "#7c5ce6", `FVG ${z.lo}–${z.hi} · ${z.status}`, false));
    // Left-edge pills for LTP, POC, S1, R1
    const ltpVal = Number(MD.ltp || (MD.candles && MD.candles.length ? MD.candles.at(-1).close : 0));
    if (ltpVal) {
      const yLtp = MS.priceToCoordinate(ltpVal);
      if (yLtp != null && yLtp > 10 && yLtp < Hh - 32) {
        x.save(); x.strokeStyle = isDark ? "rgba(244,244,245,0.55)" : "rgba(20,26,38,0.45)";
        x.setLineDash([2, 3]); x.beginPath(); x.moveTo(0, yLtp); x.lineTo(pw, yLtp); x.stroke(); x.restore();
        drawPill(x, yLtp, "LTP", isDark ? "rgba(24,24,31,0.92)" : "#ffffff", isDark ? "rgba(244,244,245,0.45)" : "#94a3b8", isDark ? "#f4f4f5" : "#141a26");
      }
    }
    if (LAY.vp && MVP) {
      const yPoc = MS.priceToCoordinate(MVP.poc);
      if (yPoc != null && yPoc > 10 && yPoc < Hh - 32) {
        drawPill(x, yPoc, `POC ${MVP.poc.toFixed(1)}`, isDark ? "rgba(14,165,233,0.18)" : "rgba(14,165,233,0.12)", "#38bdf8", isDark ? "#7dd3fc" : "#0284c7");
      }
    }
    if (LAY.pivot && MPIV) {
      const yS1 = MS.priceToCoordinate(MPIV.s1);
      if (yS1 != null && yS1 > 10 && yS1 < Hh - 32) {
        drawPill(x, yS1, `S1 ${MPIV.s1.toFixed(1)}`, isDark ? "rgba(34,197,94,0.16)" : "rgba(34,197,94,0.12)", "#22c55e", isDark ? "#86efac" : "#15803d");
      }
      const yR1 = MS.priceToCoordinate(MPIV.r1);
      if (yR1 != null && yR1 > 10 && yR1 < Hh - 32) {
        drawPill(x, yR1, `R1 ${MPIV.r1.toFixed(1)}`, isDark ? "rgba(239,68,68,0.16)" : "rgba(239,68,68,0.12)", "#ef4444", isDark ? "#fca5a5" : "#b91c1c");
      }
    }
    tdraw(x, pw);
    x.restore();
  }
  requestAnimationFrame(over);
}
function levels() {
  const r = MD.read; if (!r) { $("mlv").innerHTML = '<div class="muted">Not enough bars for a read.</div>'; $("mev").innerHTML = ""; return; }
  const st = r.structure.last, lq = r.liquidity || {};
  const z = zs => zs.length ? zs.map(q => `<div>${q.dir > 0 ? "Bull" : "Bear"} ${q.lo}–${q.hi} <span class="muted">· ${q.tested != null ? (q.tested ? "tested" : "price hasn't come back yet") : q.status} · ${Math.abs(q.dist_pct)}% ${q.dist_pct < 0 ? "below" : q.dist_pct > 0 ? "above" : "at price"}</span></div>`).join("") : '<div class="muted">none open</div>';
  $("mlv").innerHTML = `<h4>STRUCTURE</h4>${st ? `<div class="${st.dir === "bull" ? "up" : "down"}"><b>${st.type} ${st.dir === "bull" ? "up" : "down"} · ${st.time}</b></div><div class="muted">Closed ${st.dir === "bull" ? "above" : "below"} the ${st.level} swing ${st.dir === "bull" ? "high" : "low"} · ${r.structure.breaks_today} break${r.structure.breaks_today === 1 ? "" : "s"} today</div>` : '<div class="muted">no break yet</div>'}
    <h4>ZONES · ORDER BLOCKS</h4>${z(r.order_blocks)}<h4>ZONES · FAIR VALUE GAPS</h4>${z(r.fvgs)}
    <h4>LIQUIDITY</h4>${lq.pdh != null ? `<div>PDH ${lq.pdh} · PDL ${lq.pdl}</div>` : ""}<div class="muted">${lq.swept && lq.swept.length ? "Swept today: " + lq.swept.join(", ") : "Not swept today"}</div>${lq.or_hi != null ? `<div>Opening range ${lq.or_lo}–${lq.or_hi}</div>` : ""}
    <h4>ORDER FLOW</h4>${r.buyers_pct != null ? `<div>Buyers ${r.buyers_pct}% <span class="muted">(volume on up candles today)</span></div>` : '<div class="muted">no volume for an index</div>'}${r.vwap ? `<div>VWAP ${r.vwap} · price ${r.price > r.vwap ? "above" : "below"}</div>` : ""}`;
  $("mev").innerHTML = '<span style="border:none;padding-left:0" class="muted">TODAY</span>' + (r.events || []).map(e => `<span>${e.time} ${esc(e.text)}</span>`).join("");
}

// ---------- trades on the chart: the swing system on stocks, the intraday system on Nifty / indices ----------
const IDX = new Set(["NIFTY", "BANKNIFTY", "SENSEX", "FINNIFTY", "MIDCPNIFTY"]);
const isIdx = s => IDX.has(s) || String(s || "").startsWith("^");
let SLIST = null, SEXITS = {}, TLIST = null, TR = null, TSTRAT = "candidate", TEXIT = "", TH = null, TT0 = 0, SMK = [], TSEQ = 0;
LAY.trades = false;            // off when a chart opens from Smart Money / Sector Map; the Trades button (or the Lab) turns it on
function tbtn(on) { const b = document.querySelector('#mlay [data-l="trades"]'); if (b) b.classList.toggle("on", on); $("tstrat").parentElement.style.display = on ? "" : "none"; }
function tlevels() {
  if (!LAY.trades || !TR || TR.sym !== MSYM) return [];
  const lv = [];
  (TR.trades || []).filter(t => t.status !== "CLOSED").forEach(t => lv.push(t.stop, t.target ?? t.p_in, t.p_in));
  if (TR.state && TR.state.state === "FORMING") lv.push(TR.state.stop, TR.state.target);
  return lv.filter(v => v != null && isFinite(v));
}
let TSC = false;
function tscale() {        // keep a live trade's stop and target inside the price scale
  if (TSC || !MS) return; TSC = true;
  MS.applyOptions({autoscaleInfoProvider: original => { const r = original(), lv = tlevels();
    if (r && r.priceRange && lv.length) { r.priceRange.minValue = Math.min(r.priceRange.minValue, ...lv); r.priceRange.maxValue = Math.max(r.priceRange.maxValue, ...lv); }
    return r; }});
}
function loadSpCfg() {
  try { return JSON.parse(localStorage.getItem("ml_spbot_cfg") || "{}"); } catch (e) { return {}; }
}
function syncSpCfgUI() {
  const box = $("spbot_cfg");
  if (!box) return;
  box.style.display = LAY.trades && TSTRAT === "SP BOT" ? "inline-flex" : "none";
  const cfg = loadSpCfg();
  if ($("sp_mult") && cfg.mult) $("sp_mult").value = cfg.mult;
  if ($("sp_atr") && cfg.atr) $("sp_atr").value = cfg.atr;
  if ($("sp_tgt") && cfg.tgt) $("sp_tgt").value = cfg.tgt;
}
["sp_mult", "sp_atr", "sp_tgt"].forEach(id => {
  const el = $(id);
  if (el) el.onchange = () => {
    localStorage.setItem("ml_spbot_cfg", JSON.stringify({
      mult: $("sp_mult")?.value || "1.65",
      atr: $("sp_atr")?.value || "10",
      tgt: $("sp_tgt")?.value || "1.9",
    }));
    tload();
  };
});
async function tload() {
  if (!MSYM) return;
  tscale(); tbtn(LAY.trades); syncSpCfgUI();
  if (!LAY.trades) { TSEQ++; TR = null; if (MTS) MTS.setData([]); tpanel(); tmarks(); return; }
  const seq = ++TSEQ, sym = MSYM, tf = MTF, intraday = tf !== "1d";
  try {
    if (intraday && (!TLIST || !TLIST.length)) TLIST = (await (await fetch("/api/market-lab/lab/summary")).json()).list || [];
    if (!intraday && (!SLIST || !SLIST.length)) { const s = await (await fetch("/api/market-lab/lab/swing")).json(); SLIST = s.list || []; SEXITS = s.exits || {}; }
    const list = (intraday ? TLIST : SLIST) || [];
    if (TSTRAT !== "candidate" && !list.includes(TSTRAT)) TSTRAT = "candidate";
    if (TEXIT && !(intraday ? ["rr15", "rr2", "rr3", "trail", "eod"].includes(TEXIT) : SEXITS[TEXIT])) TEXIT = "";
    tsel(intraday);
    syncSpCfgUI();
    const q = new URLSearchParams({sym, tf, strat: TSTRAT === "candidate" ? "" : TSTRAT, exit: TEXIT});
    if (TSTRAT === "SP BOT") {
      q.set("atr_mult", $("sp_mult")?.value || "1.65");
      q.set("atr_period", $("sp_atr")?.value || "10");
      q.set("target_mult", $("sp_tgt")?.value || "1.9");
    }
    const r = await (await fetch("/api/market-lab/lab/trades?" + q)).json();
    if (seq !== TSEQ || sym !== MSYM) return;            // a newer chart was opened meanwhile
    if (!TR || TR.sym !== r.sym || TR.tf !== r.tf || TR.strat !== r.strat || TR.exit !== r.exit) TT0 = performance.now();
    TR = r;
  } catch (e) { if (seq === TSEQ) TR = {trades: [], note: "Strategy lab is not answering."}; }
  if (MTS) MTS.setData(LAY.trades && TR && TR.tstop ? TR.tstop : []);
  tpanel(); tmarks();
  // room on the right so a triggered / open trade's risk:reward box is not squeezed against the price axis
  if (MC) MC.timeScale().applyOptions({rightOffset: LAY.trades && TR && (TR.trades || []).some(t => t.status !== "CLOSED") ? 18 : 6});
}
function tsel(idx) {
  const list = (idx ? TLIST : SLIST) || [];
  $("tstrat").innerHTML = (idx ? `<option value="candidate">★ Nifty intraday · Index ORB</option>` : `<option value="candidate">★ Swing system · VCP</option>`) +
    list.map(s => s === "SP BOT" ? `<option value="SP BOT">⚡ SP BOT (HA · ATR Trailing)</option>` : s === "Sandeep Clean Pro v3" ? `<option value="Sandeep Clean Pro v3">🎯 Sandeep Clean Pro v3</option>` : `<option value="${esc(s)}">${idx ? "Intraday · " : "Swing · "}${esc(s)}</option>`).join("");
  $("texit").innerHTML = '<option value="">Default exit</option>' + (idx ? [["rr15", "Target 1.5R"], ["rr2", "Target 2R"], ["rr3", "Target 3R"], ["trail", "Trailing stop"], ["eod", "Hold to 15:15"]] : Object.entries(SEXITS))
    .map(([k, l]) => `<option value="${k}">${esc(l)}</option>`).join("");
  $("tstrat").value = TSTRAT; $("texit").value = TEXIT;
}
$("tstrat").onchange = e => { TSTRAT = e.target.value; tload(); };
$("texit").onchange = e => { TEXIT = e.target.value; tload(); };
setInterval(() => { if ($("modal").style.display === "flex") tload(); }, 60000);
function tmarks() {
  if (!MS || !MD) return;
  const have = new Set(MD.candles.map(c => c.time)), m = SMK.filter(k => have.has(k.time));
  if (LAY.trades && TR && TR.trades && TR.sym === MSYM) TR.trades.forEach(t => {
    if (have.has(t.t_in)) m.push({time: t.t_in, position: t.side > 0 ? "belowBar" : "aboveBar", color: "#2563eb", shape: t.side > 0 ? "arrowUp" : "arrowDown", text: t.side > 0 ? "BUY" : "SELL"});
    if (t.status === "CLOSED" && have.has(t.t_out)) m.push({time: t.t_out, position: t.side > 0 ? "aboveBar" : "belowBar", color: t.R > 0 ? "#22a05a" : "#dc3f54", shape: "circle", text: (t.R > 0 ? "+" : "") + t.R + "R"});
  });
  m.sort((a, b) => a.time - b.time);
  MS.setMarkers(m);
}
function tdraw(x, pw) {
  if (!LAY.trades || !TR || !TR.trades || !MS || TR.sym !== MSYM) return;
  const ts = MC.timeScale(), now = performance.now(), grow = Math.min(1, (now - TT0) / 520), ease = 1 - Math.pow(1 - grow, 3);
  const st = TR.state;
  if (st && st.state === "FORMING") {          // the setup is ready: show where it would trigger
    [[st.trigger, "#2563eb", `BUY ABOVE ${st.trigger} · ${st.dist_pct}% away`], [st.stop, "#dc2626", `STOP ${st.stop}`], [st.target, "#16a34a", `TARGET ${st.target} (3R)`]].forEach(([p, col, lab]) => {
      const y = MS.priceToCoordinate(p); if (y == null) return;
      x.setLineDash([6, 4]); x.strokeStyle = col; x.lineWidth = 1.2; x.beginPath(); x.moveTo(pw * .55, y); x.lineTo(pw, y); x.stroke(); x.setLineDash([]);
      x.font = "700 10px JetBrains Mono, monospace"; const w = x.measureText(lab).width + 10;
      x.globalAlpha = .6 + .4 * Math.abs(Math.sin(now / 500)); x.fillStyle = col; x.fillRect(pw * .55, y - 15, w, 14); x.globalAlpha = 1;
      x.fillStyle = "#fff"; x.textBaseline = "middle"; x.fillText(lab, pw * .55 + 5, y - 8);
    });
  }
  TR.trades.forEach(t => {
    const open = t.status !== "CLOSED";
    let a = ts.timeToCoordinate(t.t_in), b = open ? pw - 2 : ts.timeToCoordinate(t.t_out);
    if (t.status === "SIGNAL") { const xl = ts.timeToCoordinate(MD.candles.at(-1).time); a = xl != null ? Math.min(xl + 6, pw - 70) : pw - 70; }
    if (a == null || b == null) return;
    b = a + Math.max(open ? 60 : 16, b - a) * ease;
    const yE = MS.priceToCoordinate(t.p_in), yS = MS.priceToCoordinate(t.stop), yT = t.target != null ? MS.priceToCoordinate(t.target) : null;
    if (yE == null || yS == null) return;
    const hot = TH === t;
    x.globalAlpha = open ? .6 + .4 * Math.abs(Math.sin(now / 420)) : hot ? 1 : .82;
    if (yT != null) { x.fillStyle = hot ? "rgba(34,160,90,.30)" : "rgba(34,160,90,.17)"; x.fillRect(a, Math.min(yE, yT), b - a, Math.abs(yT - yE)); }
    x.fillStyle = hot ? "rgba(220,63,84,.30)" : "rgba(220,63,84,.17)"; x.fillRect(a, Math.min(yE, yS), b - a, Math.abs(yS - yE));
    x.lineWidth = 1; x.setLineDash([]); x.strokeStyle = "#475569"; x.beginPath(); x.moveTo(a, Math.round(yE) + .5); x.lineTo(b, Math.round(yE) + .5); x.stroke();
    if (!open && t.p_out != null) {
      const yX = MS.priceToCoordinate(t.p_out);
      if (yX != null) { x.setLineDash([3, 3]); x.strokeStyle = t.R > 0 ? "#15803d" : "#b91c1c"; x.beginPath(); x.moveTo(a, yE); x.lineTo(b, yX); x.stroke(); x.setLineDash([]);
        x.fillStyle = x.strokeStyle; x.beginPath(); x.arc(b, yX, 3, 0, 7); x.fill(); }
    }
    const lab = open ? `${t.status === "SIGNAL" ? "SIGNAL" : "LIVE"} ${t.side > 0 ? "LONG" : "SHORT"} · SL ${t.stop}${t.target ? " · T " + t.target : ""}` : `${t.side > 0 ? "LONG" : "SHORT"} ${t.R > 0 ? "+" : ""}${t.R}R${t.pct != null ? " · " + (t.pct > 0 ? "+" : "") + t.pct + "%" : ""}`;
    x.font = "700 10px JetBrains Mono, monospace";
    const w = x.measureText(lab).width + 10, top = Math.max(16, Math.min(yE, yS, yT ?? yE) - 4), lx = Math.max(2, Math.min(a, pw - w - 4));
    x.fillStyle = open ? "#2563eb" : t.R > 0 ? "#16a34a" : "#dc2626";
    x.beginPath(); x.roundRect ? x.roundRect(lx, top - 14, w, 14, 4) : x.rect(lx, top - 14, w, 14); x.fill();
    x.fillStyle = "#fff"; x.textBaseline = "middle"; x.fillText(lab, lx + 5, top - 7);
    if (open) {                // price tags on the live box: target, entry, stop
      x.font = "700 9.5px JetBrains Mono, monospace";
      [[yT, "T " + t.target, "#15803d"], [yE, "E " + t.p_in, "#334155"], [yS, "SL " + t.stop, "#b91c1c"]].forEach(([y, s, col]) => {
        if (y == null) return; const tw = x.measureText(s).width + 8, tx = Math.max(a + 2, b - tw - 2);
        x.fillStyle = "rgba(255,255,255,.9)"; x.fillRect(tx, y - 7, tw, 13); x.fillStyle = col; x.fillText(s, tx + 4, y); });
    }
    x.globalAlpha = 1;
  });
}
function rrbar(entry, stop, target) {
  const risk = Math.abs(entry - stop), rew = target != null ? Math.abs(target - entry) : null;
  if (!rew) return "";
  const tot = risk + rew;
  return `<div class="rr"><i style="width:${risk / tot * 100}%;background:#dc2626"></i><i style="width:${rew / tot * 100}%;background:#16a34a"></i></div>
    <div class="rrl"><span class="down">Risk ₹${risk.toFixed(2)} (${(risk / entry * 100).toFixed(1)}%)</span><b>1 : ${(rew / risk).toFixed(1)}</b><span class="up">Reward ₹${rew.toFixed(2)} (${(rew / entry * 100).toFixed(1)}%)</span></div>`;
}
function tstate(st) {
  if (!st) return "";
  const ok = (b, t) => `<span class="${b ? "up" : "down"}">${b ? "✓" : "✗"} ${t}</span>`;
  const mk = st.mkt_up ? '<span class="up">Market filter ON</span>' : '<span class="down">Market filter OFF (Nifty under 200-DMA): wait</span>';
  if (st.state === "FORMING") return `<div class="st forming"><b>SETUP READY · waiting for the trigger</b><div>Buy above <b>₹${st.trigger}</b> (${st.dist_pct}% away) on volume ≥ 1.3× average</div>
    <div>Stop ₹${st.stop} · Target ₹${st.target}</div>${rrbar(st.trigger, st.stop, st.target)}<div style="margin-top:3px">${mk}</div></div>`;
  if (st.state === "SIGNAL") return `<div class="st sig"><b>TRIGGERED at the last close · buy at the next open</b><div>~₹${st.p_in} · Stop ₹${st.stop} · Target ₹${st.target}</div>${rrbar(st.p_in, st.stop, st.target)}<div style="margin-top:3px">${mk}</div></div>`;
  if (st.state === "OPEN") return `<div class="st open"><b>OPEN TRADE</b><div>Entry ₹${st.p_in} · Stop ₹${st.stop} · Target ₹${st.target}</div>${rrbar(st.p_in, st.stop, st.target)}</div>`;
  return `<div class="st none"><b>No setup right now</b><div class="chk">${ok(st.trend, "Uptrend (200/50/20)")}${ok(st.near_high, `Near 52-week high (${st.from_high}%)`)}${ok(st.tight, "Tight 10-day base")}</div><div>${mk}</div></div>`;
}
function tpanel() {
  const el = $("tpanel"); if (!el) return;
  if (!LAY.trades) {
    el.innerHTML = `<div class="tt"><span>${isIdx(MSYM) ? "NIFTY INTRADAY" : "SWING SYSTEM"}</span><span>off</span></div>
      <button class="ton">▶ Show ${isIdx(MSYM) ? "intraday" : "swing"} trades &amp; risk:reward</button>`;
    el.querySelector(".ton").onclick = () => { LAY.trades = true; tload(); };
    return;
  }
  if (!TR || TR.sym !== MSYM) { el.innerHTML = '<div class="tt"><span>TRADES</span></div><div class="muted" style="font-size:11px;margin-top:4px">Loading…</div>'; return; }
  const head = `<div class="tt"><span>${TR.swing ? "SWING SYSTEM" : ((TR.tf || MTF).toUpperCase() + " INTRADAY")}</span><span>${TR.cost_pct ? "after " + TR.cost_pct + "% costs" : ""}</span></div>`;
  if (TR.note || TR.error) { el.innerHTML = head + `<div class="muted" style="font-size:11px;margin-top:4px">${esc(TR.note || TR.error)}</div>`; return; }
  const s = TR.summary || {}, list = TR.trades.map((t, i) => [t, i]).reverse();
  const tm = t => new Date(t * 1000).toLocaleString("en-IN", TR.swing ? {timeZone: "Asia/Kolkata", day: "2-digit", month: "short", year: "2-digit"} : {timeZone: "Asia/Kolkata", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit"});
  const hold = TR.days_held && TR.days_held.length ? Math.round(TR.days_held.reduce((a, b) => a + b, 0) / TR.days_held.length) : null;
  el.innerHTML = head + `<div class="tn">${TR.candidate ? "★ " : ""}${esc(TR.strat)} <span class="muted">· ${TR.swing ? "exit " + esc(TR.exit_name) : ({rr15: "target 1.5R", rr2: "target 2R", rr3: "target 3R", trail: "trailing stop", eod: "hold to 15:15"})[TR.exit]}</span></div>
    ${TR.swing ? tstate(TR.state) : ""}
    <div class="ts"><div>Trades<b>${s.n || 0}</b></div><div>Win rate<b>${s.win != null ? s.win + "%" : "–"}</b></div><div>Net<b class="${(s.totR || 0) >= 0 ? "up" : "down"}">${(s.totR || 0) > 0 ? "+" : ""}${s.totR || 0}R</b></div>
      ${TR.swing ? `<div>Sum of trades<b class="${(s.pct || 0) >= 0 ? "up" : "down"}">${(s.pct || 0) > 0 ? "+" : ""}${s.pct || 0}%</b></div><div>Avg / trade<b class="${(s.avgR || 0) >= 0 ? "up" : "down"}">${s.avgR != null ? (s.avgR > 0 ? "+" : "") + s.avgR + "R" : "–"}</b></div><div>Avg hold<b>${hold != null ? hold + "d" : "–"}</b></div>` : ""}</div>
    <div class="tl">${list.map(([t, i]) => `<div class="tr ${t.status !== "CLOSED" ? "live" : ""}" data-i="${i}"><span>${tm(t.t_in)} <b class="${t.side > 0 ? "up" : "down"}">${t.side > 0 ? "LONG" : "SHORT"}</b>${t.reason && t.status === "CLOSED" ? ` <span class="muted" style="font-size:10px">· ${esc(t.reason)}</span>` : ""}</span><span>${t.status === "CLOSED" ? `${t.p_in} → ${t.p_out} <b class="${t.R > 0 ? "up" : "down"}">${t.R > 0 ? "+" : ""}${t.R}R${t.pct != null ? ` ${t.pct > 0 ? "+" : ""}${t.pct}%` : ""}</b>` : `<b style="color:#2563eb">${t.status}</b> ${t.p_in} · SL ${t.stop}`}</span></div>`).join("") || '<div class="muted" style="font-size:11px;margin:4px 0">No trades for this strategy in the history.</div>'}</div>
    ${TR.swing ? `<div class="warn" style="background:#e8f6ee;color:#17603a">Backtest of fixed rules on your own data, after delivery costs. Past results do not predict future returns. Not a recommendation: decide for yourself.</div>` : `<div class="warn">${esc((TR.tf || MTF).toUpperCase())} intraday backtest on ${esc(MSYM)} after costs. Past results do not predict future returns.</div>`}`;
  el.querySelectorAll(".tr").forEach(r => {
    const t = TR.trades[+r.dataset.i];
    if (MD && MD.candles.length && t.t_in < MD.candles[0].time) { r.style.opacity = .55; r.title = "Older than this chart's history"; }
    r.onmouseenter = () => { TH = t; }; r.onmouseleave = () => { TH = null; };
    r.onclick = () => { if (!MD || t.t_in < MD.candles[0].time) return; const k = MD.candles.findIndex(c => c.time >= t.t_in); if (k >= 0) MC.timeScale().setVisibleLogicalRange({from: k - 60, to: k + 60}); };
  });
}

// ---------- research note under the chart: business, results, finances, valuation, industry, economy, SWOT, score ----------
let RPT = null, RSEQ = 0;
const rf = (v, d = 0) => v == null || !isFinite(v) ? "–" : Number(v).toLocaleString("en-IN", {maximumFractionDigits: d, minimumFractionDigits: d});
const rsg = (v, d = 0) => v == null ? "–" : (v > 0 ? "+" : "") + rf(v, d);
async function rload() {
  const el = $("rpt"); if (!el) return;
  if (!MSYM || isIdx(MSYM)) { el.innerHTML = ""; RPT = null; return; }
  if (RPT && RPT.sym === MSYM) return;
  const seq = ++RSEQ, sym = MSYM;
  el.innerHTML = `<div class="rp"><div class="rp-load"><span class="rp-spin"></span>Building the research note for <b>${esc(sym)}</b> from NSE filings… (first time takes up to 20 s)</div></div>`;
  try {
    const r = await (await fetch("/api/market-lab/research?sym=" + encodeURIComponent(sym))).json();
    if (seq !== RSEQ || sym !== MSYM) return;
    if (r.error) { el.innerHTML = ""; return; }
    RPT = r; rdraw();
  } catch (e) { if (seq === RSEQ) el.innerHTML = '<div class="rp"><div class="muted">Research note unavailable right now.</div></div>'; }
}
function ring(score, grade) {
  const c = 2 * Math.PI * 34, col = score >= 75 ? "#16a34a" : score >= 62 ? "#65a30d" : score >= 48 ? "#d97706" : score >= 35 ? "#ea580c" : "#dc2626";
  return `<svg viewBox="0 0 84 84" class="rp-ring"><circle cx="42" cy="42" r="34" fill="none" stroke="#eef1f5" stroke-width="8"/>
    <circle cx="42" cy="42" r="34" fill="none" stroke="${col}" stroke-width="8" stroke-linecap="round" stroke-dasharray="${c}" stroke-dashoffset="${c}" transform="rotate(-90 42 42)" style="--to:${c * (1 - (score || 0) / 100)}" class="rp-arc"/>
    <text x="42" y="44" text-anchor="middle" font-size="22" font-weight="800" fill="${col}" font-family="Inter">${score ?? "–"}</text>
    <text x="42" y="58" text-anchor="middle" font-size="8.5" font-weight="700" fill="#6b7385" font-family="Inter">OUT OF 100</text></svg>
    <div class="rp-grade" style="color:${col}">${esc(grade || "")}</div>`;
}
function qchart(rs) {
  if (!rs.length) return '<div class="muted">No quarterly results filed with NSE.</div>';
  const W = 320, H = 120, n = rs.length, bw = W / n, mx = Math.max(...rs.map(x => x.income || 0), 1), pm = Math.max(...rs.map(x => Math.abs(x.profit || 0)), 1);
  const bars = rs.map((x, i) => { const h = (x.income || 0) / mx * (H - 38); return `<rect x="${i * bw + bw * .16}" y="${H - 18 - h}" width="${bw * .68}" height="${h}" rx="2" fill="#dbe5f7" class="rp-bar" style="animation-delay:${i * .05}s"><title>${x.label}: income ₹${rf(x.income)} cr</title></rect>`; }).join("");
  const pts = rs.map((x, i) => x.profit == null ? null : [i * bw + bw / 2, H - 18 - (x.profit > 0 ? x.profit / pm * (H - 46) : 0) - 4, x]).filter(Boolean);
  const line = pts.length > 1 ? `<polyline points="${pts.map(p => p[0] + "," + p[1]).join(" ")}" fill="none" stroke="#16a34a" stroke-width="2" class="rp-line"/>` : "";
  const dots = pts.map(([x, y, r]) => `<circle cx="${x}" cy="${y}" r="3.2" fill="${r.profit >= 0 ? "#16a34a" : "#dc2626"}"><title>${r.label}: profit ₹${rf(r.profit)} cr</title></circle>`).join("");
  const labs = rs.map((x, i) => `<text x="${i * bw + bw / 2}" y="${H - 5}" text-anchor="middle" font-size="9" fill="#8a93a6">${x.label}</text>`).join("");
  return `<svg viewBox="0 0 ${W} ${H}" class="rp-q">${bars}${line}${dots}${labs}</svg><div class="rp-leg"><i style="background:#dbe5f7"></i>Income (bars) <i style="background:#16a34a;height:3px"></i>Profit (line) · ₹ crore, from NSE filings</div>`;
}
function rdraw() {
  const r = RPT, el = $("rpt"), t = r.ttm || {}, sec = r.sector_strength || {}, tech = r.tech || {};
  const sc = Object.entries(r.scores || {}).filter(([, v]) => v != null);
  const bar = v => `<div class="rp-sb"><i style="width:${v * 10}%;background:${v >= 7 ? "#16a34a" : v >= 5 ? "#d97706" : "#dc2626"}"></i></div>`;
  const lo = r.low52, hi = r.high52, pos = lo && hi && r.ltp ? Math.max(0, Math.min(100, (r.ltp - lo) / (hi - lo) * 100)) : null;
  const peVs = r.pe && r.sector_pe ? r.pe / r.sector_pe : null;
  const push = e => e.push === 1 ? '<b class="up">▲ helping now</b>' : e.push === -1 ? '<b class="down">▼ hurting now</b>' : e.push === 0 ? '<b style="color:#d97706">⚠ big swing</b>' : '<span class="muted">steady</span>';
  const eff = e => e.effect > 0 ? "helps when it rises" : e.effect < 0 ? "hurts when it rises" : "matters both ways";
  const effInr = e => e.factor === "inr" ? (e.effect > 0 ? "helps when the rupee weakens" : e.effect < 0 ? "hurts when the rupee weakens" : "matters both ways") : e.factor === "rates" ? (e.effect > 0 ? "helps when rates fall" : "matters both ways") : eff(e);
  const sw = r.swot || {};
  el.innerHTML = `<div class="rp">
    <div class="rp-top">
      <div class="rp-id"><div class="h">RESEARCH NOTE · ${esc(new Date(r.built * 1000).toLocaleDateString("en-IN", {day: "2-digit", month: "short", year: "numeric"}))}</div>
        <div class="rp-name">${esc(r.name || r.sym)}</div>
        <div class="rp-tags">${[r.macro, r.sector, r.industry, r.basic].filter(Boolean).map(x => `<span>${esc(x)}</span>`).join("<em>›</em>")}${r.index ? `<span class="b">${esc(r.index)}</span>` : ""}</div></div>
      <div class="rp-score">${ring(r.total, r.grade)}</div>
      <div class="rp-sc">${sc.map(([k, v]) => `<div class="rp-sr"><span>${esc(k)}</span>${bar(v)}<b>${v.toFixed(1)}</b></div>`).join("")}</div>
    </div>

    <div class="rp-sec"><div class="h">IN SIMPLE WORDS</div>
      ${r.summary.map(l => `<p>${esc(l)}</p>`).join("")}
      ${r.wiki ? `<p class="rp-wiki">${esc(r.wiki.text)} ${r.wiki.url ? `<a href="${esc(r.wiki.url)}" target="_blank" rel="noopener">Wikipedia ↗</a>` : ""}</p>` : ""}</div>

    <div class="rp-grid">
      <div class="rp-card"><div class="h">RESULTS · LAST ${r.results.length} QUARTERS</div>${qchart(r.results)}
        <div class="rp-kv"><div>12-month income<b>₹${rf(t.income)} cr</b></div><div>12-month profit<b class="${(t.profit || 0) >= 0 ? "up" : "down"}">₹${rf(t.profit)} cr</b></div>
          <div>Profit on ₹100 sales<b>₹${rf(t.margin, 1)}</b><span>typical ~₹${t.norm}</span></div><div>Income growth<b class="${(t.g_inc || 0) >= 0 ? "up" : "down"}">${rsg(t.g_inc)}%</b><span>vs a year ago</span></div>
          <div>Profit growth<b class="${(t.g_pat || 0) >= 0 ? "up" : "down"}">${rsg(t.g_pat)}%</b><span>vs a year ago</span></div><div>Profitable quarters<b>${t.profit_q} of ${t.n_q}</b></div></div></div>

      <div class="rp-card"><div class="h">FINANCES & VALUATION</div>
        <div class="rp-kv"><div>Market value<b>₹${rf(r.mcap_cr)} cr</b></div><div>Price ÷ yearly profit (P/E)<b>${rf(r.pe, 1)}×</b><span>sector ~${rf(r.sector_pe, 1)}×</span></div>
          ${r.financial ? `<div>Debt check<b>n/a</b><span>banks & lenders borrow by design</span></div>` : `<div>Debt ÷ own capital<b class="${(r.balance.de ?? 0) < 1 ? "up" : "down"}">${rf(r.balance.de, 2)}×</b><span>last detailed filing ${esc(r.balance.as_of || "–")} · own business</span></div>`}
          <div>Delivery today<b>${rf(r.delivery, 1)}%</b><span>shares actually taken home</span></div></div>
        ${peVs ? `<div class="rp-gl"><span>Cheaper than sector</span><span>Same</span><span>Costlier</span></div><div class="rp-g"><i style="left:${Math.max(2, Math.min(98, (peVs - .4) / 1.6 * 100))}%"></i></div>` : ""}
        ${pos != null ? `<div class="h" style="margin-top:10px">52-WEEK RANGE</div><div class="rp-rg"><span>₹${rf(lo, 1)}</span><div><i style="left:${pos}%"></i></div><span>₹${rf(hi, 1)}</span></div>` : ""}
        <div class="rp-kv" style="margin-top:6px"><div>1-year return<b class="${(tech.ret1y || 0) >= 0 ? "up" : "down"}">${rsg(tech.ret1y, 1)}%</b></div><div>vs Nifty (3 months)<b class="${(tech.rs63 || 0) >= 0 ? "up" : "down"}">${rsg(tech.rs63, 1)}</b></div></div></div>

      <div class="rp-card"><div class="h">INDUSTRY · ${esc(r.basic || r.industry || "")}</div>
        <p class="rp-p">${esc(r.what)}</p>
        <div class="rp-kv"><div>${esc(sec.sector || "Sector")} · 3 months<b class="${(sec.sector_3m || 0) >= 0 ? "up" : "down"}">${rsg(sec.sector_3m, 1)}%</b></div><div>Nifty · 3 months<b class="${(sec.nifty_3m || 0) >= 0 ? "up" : "down"}">${rsg(sec.nifty_3m, 1)}%</b></div></div>
        ${r.peers.length ? `<table class="rp-t"><tr><th>Peers</th><th>Value ₹ cr</th><th>P/E</th></tr>${r.peers.map(p => `<tr data-s="${esc(p.sym)}"><td><b>${esc(p.sym)}</b> <span class="muted">${esc(p.name)}</span></td><td>${rf(p.mcap_cr)}</td><td>${rf(p.pe, 1)}</td></tr>`).join("")}</table>` : ""}</div>

      <div class="rp-card"><div class="h">ECONOMY · WHAT MOVES THIS BUSINESS</div>
        ${r.economy.map(e => `<div class="rp-ec"><div><b>${esc(e.name)}</b> <span class="muted">· ${effInr(e)}</span><div class="muted">${esc(e.why)}</div></div>
          <div class="rp-ecr">${e.reading ? `<span class="mono">${rsg(e.reading.chg3m, 1)}% <span class="muted">3 mo</span></span><br>` : ""}${push(e)}</div></div>`).join("") || '<div class="muted">No specific drivers.</div>'}</div>
    </div>

    <div class="rp-swot">${[["Strengths", "s"], ["Weaknesses", "w"], ["Opportunities", "o"], ["Threats", "t"]].map(([k, c]) => `<div class="rp-sw ${c}"><div class="h">${k.toUpperCase()}</div><ul>${(sw[k] || []).map(x => `<li>${esc(x)}</li>`).join("")}</ul></div>`).join("")}</div>
    <div class="rp-foot">Rules-based note built from ${esc(r.sources.join(" · "))}. The score weighs business ${r.weights.Business}, growth ${r.weights.Growth}, profitability ${r.weights.Profitability}, financial health ${r.weights["Financial health"]}, valuation ${r.weights.Valuation}, industry & economy ${r.weights["Industry & economy"]}, momentum ${r.weights.Momentum}. Debt figures come from NSE's older detailed filing (date shown). Not investment advice.</div>
  </div>`;
  el.querySelectorAll(".rp-t tr[data-s]").forEach(tr => tr.onclick = () => { MSYM = tr.dataset.s; typeof loadChart === "function" ? loadChart() : mload(); });
}

window.labShow = (sym, strat, tf) => { TSTRAT = strat || "candidate"; TEXIT = ""; LAY.trades = true; MSYM = sym; MTF = tf || (isIdx(sym) ? "5m" : "1d"); $("modal").style.display = "flex"; $("tip").style.display = "none"; loadChart(); clearInterval(MQ); MQ = setInterval(liveCandle, 3000); };
window.openChart = openChart;     // tiles and cards call it from their HTML


(function() {
  window.__isDark = function() {
    return document.documentElement.classList.contains("dark");
  };
  function applyTheme(mode) {
    var dark = mode === "dark";
    document.documentElement.classList.toggle("dark", dark);
    if (typeof C !== "undefined" && C) {
      C.ink = dark ? "#f4f4f5" : "#141a26";
      C.grid = dark ? "#27272a" : "#dfe3ea";
      C.blue = dark ? "#60a5fa" : "#3b5bdb";
    }
    if (typeof MC !== "undefined" && MC && typeof MC.applyOptions === "function") {
      MC.applyOptions({
        layout: { attributionLogo: false, background: { color: dark ? "#111116" : "#fff" }, textColor: dark ? "#a1a1aa" : "#6b7487" },
        grid: { vertLines: { color: dark ? "#1f1f27" : "#f1f3f6" }, horzLines: { color: dark ? "#1f1f27" : "#f1f3f6" } },
        timeScale: { borderColor: dark ? "#27272a" : "#d9dee6" },
        rightPriceScale: { borderColor: dark ? "#27272a" : "#d9dee6" }
      });
    }
    if (typeof draw === "function" && typeof D !== "undefined" && D) {
      try { draw(); drawBeads(); } catch (e) {}
    }
    if (typeof render === "function" && typeof DATA !== "undefined" && DATA) {
      try { render(); } catch (e) {}
    }
  }
  try {
    var qTheme = new URLSearchParams(window.location.search).get("theme");
    var pDark = false;
    try { pDark = window.parent && window.parent.document.documentElement.classList.contains("dark"); } catch (e) {}
    applyTheme(qTheme || (pDark ? "dark" : "light"));
  } catch (e) {}
  window.addEventListener("message", function(ev) {
    if (ev.data && ev.data.type === "SET_THEME") {
      applyTheme(ev.data.theme);
    }
  });
})();

(function() {
  function openTerminal() {
    var sym = (typeof MSYM !== "undefined" && MSYM) ? MSYM : "NIFTY";
    var tf = (typeof MTF !== "undefined" && MTF) ? MTF : null;
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({ type: "OPEN_IN_SHOONYA_TERMINAL", symbol: sym, tf: tf }, "*");
    }
  }
  var btn = document.getElementById("openShoonyaBtn");
  if (btn) btn.addEventListener("click", openTerminal);
  var logoBtn = document.getElementById("spLogoBtn");
  if (logoBtn) logoBtn.addEventListener("click", openTerminal);
})();

(function() {
  var fsBtn = document.getElementById("mfs");
  var modal = document.getElementById("modal");
  if (fsBtn && modal) {
    fsBtn.addEventListener("click", function() {
      var on = modal.classList.toggle("fs");
      fsBtn.textContent = on ? "⤡ Normal" : "⤢ Fullscreen";
      setTimeout(function() {
        var mcEl = document.getElementById("mc");
        if (typeof MC !== "undefined" && MC && mcEl) {
          MC.resize(mcEl.clientWidth, mcEl.clientHeight);
        }
        window.dispatchEvent(new Event("resize"));
      }, 60);
    });
  }

  // ---------- SP BOT Radar (15m default: Pre-Signals, Top 20 BUY/SELL, Entering Top 20) ----------
  function renderSpRadar() {
    var body = $("sprBody");
    if (!body) return;
    if (!SPR_DATA) {
      body.innerHTML = `<div class="spr-empty">Scanning SP BOT (${esc(SPR_TF)})...</div>`;
      return;
    }
    var pre = SPR_DATA.pre_signals || [];
    var buy = SPR_DATA.top20_buy || [];
    var sell = SPR_DATA.top20_sell || [];
    var enter = SPR_DATA.entering_top20 || [];
    if ($("sprCntPre")) $("sprCntPre").textContent = pre.length;
    if ($("sprCntBuy")) $("sprCntBuy").textContent = buy.length;
    if ($("sprCntSell")) $("sprCntSell").textContent = sell.length;
    if ($("sprCntEnter")) $("sprCntEnter").textContent = enter.length;
    if ($("sprBadgeCount")) $("sprBadgeCount").textContent = pre.length;
    var warmN = Number(SPR_DATA.warming || 0);
    if ($("sprMeta")) {
      $("sprMeta").textContent = warmN > 0
        ? `TF: ${SPR_DATA.tf || SPR_TF} · ${SPR_DATA.scanned || 0}/${SPR_DATA.total_targets || 0} ready (loading ${warmN}...)`
        : `TF: ${SPR_DATA.tf || SPR_TF} · Scanned ${SPR_DATA.scanned || 0} stocks`;
    }

    var rows = SPR_TAB === "pre" ? pre : (SPR_TAB === "buy" ? buy : (SPR_TAB === "sell" ? sell : enter));
    if (!rows.length) {
      body.innerHTML = warmN > 0
        ? `<div class="spr-empty">Loading SP BOT (${esc(SPR_TF)})... ${SPR_DATA.scanned || 0}/${SPR_DATA.total_targets || 0} ready</div>`
        : `<div class="spr-empty">No stocks in this filter right now (${esc(SPR_TF)}).</div>`;
      return;
    }
    body.innerHTML = rows.map(function(it) {
      var rk = it.in_top20 ? `Top #${it.rank}` : `Rank #${it.rank}`;
      var pctCls = (it.pct || 0) >= 0 ? "up" : "down";
      var flipInfo = it.next_flip_price != null ? `${esc(it.next_flip_label || "Flip")} ₹${Number(it.next_flip_price).toLocaleString("en-IN")}` : "";
      var sigTime = it.entry_time && it.entry_time !== "-" ? ` · ${esc(it.trend || "")} @ ${esc(it.entry_time)}` : "";
      return `<div class="spr-row" data-sym="${esc(it.sym)}">
        <div>
          <div class="spr-sym">${esc(it.sym)} ${spBadgeHTML(it.sym)}</div>
          <div class="spr-sub">${rk} · ${esc(it.sector || "")}${sigTime}</div>
        </div>
        <div class="spr-num">
          <div>₹${Number(it.ltp || 0).toLocaleString("en-IN", {minimumFractionDigits: 2})}</div>
          <div class="${pctCls}">${pc(it.pct || 0)}</div>
        </div>
        <div class="spr-num">
          <div style="color:#fbbf24;font-weight:700">${it.gap_pct != null ? it.gap_pct + "% gap" : "–"}</div>
          <div class="muted" style="font-size:9.5px">${flipInfo}</div>
        </div>
      </div>`;
    }).join("");
    body.querySelectorAll(".spr-row[data-sym]").forEach(function(row) {
      row.addEventListener("click", function() {
        openChart(row.dataset.sym, SPR_TF, "SP BOT");
      });
    });
  }

  var sprWarmTimer = null;
  async function loadSpRadar(force) {
    try {
      var cfg = loadSpCfg();
      var q = new URLSearchParams({
        tf: SPR_TF,
        atr_mult: cfg.mult || "1.65",
        atr_period: cfg.atr || "10",
        target_mult: cfg.tgt || "1.9",
        top_n: "40",
        force: force ? "1" : "0",
      });
      var res = await fetch("/api/market-lab/sm/sp-radar?" + q.toString());
      if (!res.ok || res.redirected) {
        var b = $("sprBody");
        if (b) {
          b.innerHTML = res.status === 404
            ? `<div class="spr-empty">Server restart required (404): restart <code>app.py</code> so <code>/api/market-lab/sm/sp-radar</code> is active.</div>`
            : `<div class="spr-empty">SP Radar error (HTTP ${res.status}${res.redirected ? " · Login required" : ""}).</div>`;
        }
        return;
      }
      SPR_DATA = await res.json();
      renderSpRadar();
      if (D && !document.querySelector("#modal[style*=flex]")) tiles();
      if (SPR_DATA && Number(SPR_DATA.warming || 0) > 0) {
        clearTimeout(sprWarmTimer);
        sprWarmTimer = setTimeout(function() { loadSpRadar(true); }, 2500);
      }
    } catch (e) {
      var b = $("sprBody");
      if (b && !SPR_DATA) b.innerHTML = `<div class="spr-empty">SP Radar network error: ${esc(e && e.message ? e.message : "failed")}</div>`;
    }
  }

  var sprBtn = $("spradarBtn"), sprPanel = $("spradar"), sprClose = $("sprClose"), sprTfEl = $("sprTf"), sprRef = $("sprRefresh");
  if (sprBtn && sprPanel) {
    sprBtn.addEventListener("click", function() {
      var open = sprPanel.classList.toggle("open");
      sprBtn.classList.toggle("on", open);
      if (open) loadSpRadar(false);
    });
  }
  if (sprClose && sprPanel) {
    sprClose.addEventListener("click", function() {
      sprPanel.classList.remove("open");
      if (sprBtn) sprBtn.classList.remove("on");
    });
  }
  if (sprTfEl) {
    sprTfEl.value = SPR_TF;
    sprTfEl.addEventListener("change", function() {
      SPR_TF = sprTfEl.value || "15m";
      loadSpRadar(true);
    });
  }
  if (sprRef) {
    sprRef.addEventListener("click", function() { loadSpRadar(true); });
  }
  document.querySelectorAll(".spr-tab").forEach(function(tabBtn) {
    tabBtn.addEventListener("click", function() {
      SPR_TAB = tabBtn.dataset.tab || "pre";
      document.querySelectorAll(".spr-tab").forEach(function(b) { b.classList.toggle("on", b === tabBtn); });
      renderSpRadar();
    });
  });
  setTimeout(function() { loadSpRadar(false); }, 1800);
  setInterval(function() { loadSpRadar(false); }, 30000);
})();

(function() {
  var cBtn = document.getElementById("mcfs");
  var modal = document.getElementById("modal");
  if (cBtn && modal) {
    cBtn.addEventListener("click", function() {
      modal.classList.remove("fs");
      var on = modal.classList.toggle("fs-chart");
      var fsBtn = document.getElementById("mfs");
      if (fsBtn) fsBtn.textContent = "⤢ Fullscreen";
      cBtn.title = on ? "Restore Chart" : "Maximize Chart Only";
      setTimeout(function() {
        var mcEl = document.getElementById("mc");
        if (typeof MC !== "undefined" && MC && mcEl) {
          MC.resize(mcEl.clientWidth, mcEl.clientHeight);
        }
        window.dispatchEvent(new Event("resize"));
      }, 60);
    });
  }

  // ---------- SP BOT Radar (15m default: Pre-Signals, Top 20 BUY/SELL, Entering Top 20) ----------
  function renderSpRadar() {
    var body = $("sprBody");
    if (!body) return;
    if (!SPR_DATA) {
      body.innerHTML = `<div class="spr-empty">Scanning SP BOT (${esc(SPR_TF)})...</div>`;
      return;
    }
    var pre = SPR_DATA.pre_signals || [];
    var buy = SPR_DATA.top20_buy || [];
    var sell = SPR_DATA.top20_sell || [];
    var enter = SPR_DATA.entering_top20 || [];
    if ($("sprCntPre")) $("sprCntPre").textContent = pre.length;
    if ($("sprCntBuy")) $("sprCntBuy").textContent = buy.length;
    if ($("sprCntSell")) $("sprCntSell").textContent = sell.length;
    if ($("sprCntEnter")) $("sprCntEnter").textContent = enter.length;
    if ($("sprBadgeCount")) $("sprBadgeCount").textContent = pre.length;
    var warmN = Number(SPR_DATA.warming || 0);
    if ($("sprMeta")) {
      $("sprMeta").textContent = warmN > 0
        ? `TF: ${SPR_DATA.tf || SPR_TF} · ${SPR_DATA.scanned || 0}/${SPR_DATA.total_targets || 0} ready (loading ${warmN}...)`
        : `TF: ${SPR_DATA.tf || SPR_TF} · Scanned ${SPR_DATA.scanned || 0} stocks`;
    }

    var rows = SPR_TAB === "pre" ? pre : (SPR_TAB === "buy" ? buy : (SPR_TAB === "sell" ? sell : enter));
    if (!rows.length) {
      body.innerHTML = warmN > 0
        ? `<div class="spr-empty">Loading SP BOT (${esc(SPR_TF)})... ${SPR_DATA.scanned || 0}/${SPR_DATA.total_targets || 0} ready</div>`
        : `<div class="spr-empty">No stocks in this filter right now (${esc(SPR_TF)}).</div>`;
      return;
    }
    body.innerHTML = rows.map(function(it) {
      var rk = it.in_top20 ? `Top #${it.rank}` : `Rank #${it.rank}`;
      var pctCls = (it.pct || 0) >= 0 ? "up" : "down";
      var flipInfo = it.next_flip_price != null ? `${esc(it.next_flip_label || "Flip")} ₹${Number(it.next_flip_price).toLocaleString("en-IN")}` : "";
      var sigTime = it.entry_time && it.entry_time !== "-" ? ` · ${esc(it.trend || "")} @ ${esc(it.entry_time)}` : "";
      return `<div class="spr-row" data-sym="${esc(it.sym)}">
        <div>
          <div class="spr-sym">${esc(it.sym)} ${spBadgeHTML(it.sym)}</div>
          <div class="spr-sub">${rk} · ${esc(it.sector || "")}${sigTime}</div>
        </div>
        <div class="spr-num">
          <div>₹${Number(it.ltp || 0).toLocaleString("en-IN", {minimumFractionDigits: 2})}</div>
          <div class="${pctCls}">${pc(it.pct || 0)}</div>
        </div>
        <div class="spr-num">
          <div style="color:#fbbf24;font-weight:700">${it.gap_pct != null ? it.gap_pct + "% gap" : "–"}</div>
          <div class="muted" style="font-size:9.5px">${flipInfo}</div>
        </div>
      </div>`;
    }).join("");
    body.querySelectorAll(".spr-row[data-sym]").forEach(function(row) {
      row.addEventListener("click", function() {
        openChart(row.dataset.sym, SPR_TF, "SP BOT");
      });
    });
  }

  var sprWarmTimer = null;
  async function loadSpRadar(force) {
    try {
      var cfg = loadSpCfg();
      var q = new URLSearchParams({
        tf: SPR_TF,
        atr_mult: cfg.mult || "1.65",
        atr_period: cfg.atr || "10",
        target_mult: cfg.tgt || "1.9",
        top_n: "40",
        force: force ? "1" : "0",
      });
      var res = await fetch("/api/market-lab/sm/sp-radar?" + q.toString());
      if (!res.ok || res.redirected) {
        var b = $("sprBody");
        if (b) {
          b.innerHTML = res.status === 404
            ? `<div class="spr-empty">Server restart required (404): restart <code>app.py</code> so <code>/api/market-lab/sm/sp-radar</code> is active.</div>`
            : `<div class="spr-empty">SP Radar error (HTTP ${res.status}${res.redirected ? " · Login required" : ""}).</div>`;
        }
        return;
      }
      SPR_DATA = await res.json();
      renderSpRadar();
      if (D && !document.querySelector("#modal[style*=flex]")) tiles();
      if (SPR_DATA && Number(SPR_DATA.warming || 0) > 0) {
        clearTimeout(sprWarmTimer);
        sprWarmTimer = setTimeout(function() { loadSpRadar(true); }, 2500);
      }
    } catch (e) {
      var b = $("sprBody");
      if (b && !SPR_DATA) b.innerHTML = `<div class="spr-empty">SP Radar network error: ${esc(e && e.message ? e.message : "failed")}</div>`;
    }
  }

  var sprBtn = $("spradarBtn"), sprPanel = $("spradar"), sprClose = $("sprClose"), sprTfEl = $("sprTf"), sprRef = $("sprRefresh");
  if (sprBtn && sprPanel) {
    sprBtn.addEventListener("click", function() {
      var open = sprPanel.classList.toggle("open");
      sprBtn.classList.toggle("on", open);
      if (open) loadSpRadar(false);
    });
  }
  if (sprClose && sprPanel) {
    sprClose.addEventListener("click", function() {
      sprPanel.classList.remove("open");
      if (sprBtn) sprBtn.classList.remove("on");
    });
  }
  if (sprTfEl) {
    sprTfEl.value = SPR_TF;
    sprTfEl.addEventListener("change", function() {
      SPR_TF = sprTfEl.value || "15m";
      loadSpRadar(true);
    });
  }
  if (sprRef) {
    sprRef.addEventListener("click", function() { loadSpRadar(true); });
  }
  document.querySelectorAll(".spr-tab").forEach(function(tabBtn) {
    tabBtn.addEventListener("click", function() {
      SPR_TAB = tabBtn.dataset.tab || "pre";
      document.querySelectorAll(".spr-tab").forEach(function(b) { b.classList.toggle("on", b === tabBtn); });
      renderSpRadar();
    });
  });
  setTimeout(function() { loadSpRadar(false); }, 1800);
  setInterval(function() { loadSpRadar(false); }, 30000);
})();

(function() {
  document.querySelectorAll("#fside .pillbtn").forEach(function(btn) {
    btn.addEventListener("click", function() {
      SIDE_FILTER = btn.dataset.side || "all";
      document.querySelectorAll("#fside .pillbtn").forEach(function(b) {
        b.classList.toggle("on", b === btn);
      });
      render();
    });
  });
  var secEl = $("fsec");
  if (secEl) {
    secEl.addEventListener("change", function() {
      SEC_FILTER = secEl.value || "ALL";
      render();
    });
  }
  var sortEl = $("fsort");
  if (sortEl) {
    sortEl.addEventListener("change", function() {
      SORT_BY = sortEl.value || "disp";
      render();
    });
  }
  document.querySelectorAll("#fchart .pillbtn").forEach(function(btn) {
    btn.addEventListener("click", function() {
      TILE_CHART = btn.dataset.ct || "candles";
      document.querySelectorAll("#fchart .pillbtn").forEach(function(b) {
        b.classList.toggle("on", b === btn);
      });
      tiles();
    });
  });
  var slEl = $("smslider"), plEl = $("smplay"), atEl = $("smat");
  function syncSliderUI() {
    if (!slEl || !atEl) return;
    var nm = nowMin();
    slEl.max = Math.max(5, nm);
    if (AT == null) { slEl.value = nm; atEl.textContent = "Now · live"; }
    else { slEl.value = AT; atEl.textContent = atTimeStr(AT); }
  }
  function stopPlay() {
    if (SM_PLAY) { clearInterval(SM_PLAY); SM_PLAY = null; }
    if (plEl) { plEl.textContent = "▶ Replay"; plEl.classList.remove("on"); }
  }
  if (slEl) {
    syncSliderUI();
    slEl.addEventListener("input", function() {
      stopPlay();
      var v = +slEl.value, nm = nowMin();
      AT = v >= nm ? null : Math.max(5, v);
      syncSliderUI();
      if (D) { G = geometry(); draw(); beads(); }
    });
  }
  if (plEl) {
    plEl.addEventListener("click", function() {
      if (SM_PLAY) { stopPlay(); return; }
      var nm = nowMin();
      if (AT == null || AT >= nm) AT = 5;
      plEl.textContent = "❚❚ Pause"; plEl.classList.add("on");
      SM_PLAY = setInterval(function() {
        var curMax = nowMin();
        AT += 5;
        if (AT >= curMax) { AT = null; stopPlay(); }
        syncSliderUI();
        if (D) { G = geometry(); draw(); beads(); }
      }, 220);
    });
  }

  // ---------- SP BOT Radar (15m default: Pre-Signals, Top 20 BUY/SELL, Entering Top 20) ----------
  function renderSpRadar() {
    var body = $("sprBody");
    if (!body) return;
    if (!SPR_DATA) {
      body.innerHTML = `<div class="spr-empty">Scanning SP BOT (${esc(SPR_TF)})...</div>`;
      return;
    }
    var pre = SPR_DATA.pre_signals || [];
    var buy = SPR_DATA.top20_buy || [];
    var sell = SPR_DATA.top20_sell || [];
    var enter = SPR_DATA.entering_top20 || [];
    if ($("sprCntPre")) $("sprCntPre").textContent = pre.length;
    if ($("sprCntBuy")) $("sprCntBuy").textContent = buy.length;
    if ($("sprCntSell")) $("sprCntSell").textContent = sell.length;
    if ($("sprCntEnter")) $("sprCntEnter").textContent = enter.length;
    if ($("sprBadgeCount")) $("sprBadgeCount").textContent = pre.length;
    var warmN = Number(SPR_DATA.warming || 0);
    if ($("sprMeta")) {
      $("sprMeta").textContent = warmN > 0
        ? `TF: ${SPR_DATA.tf || SPR_TF} · ${SPR_DATA.scanned || 0}/${SPR_DATA.total_targets || 0} ready (loading ${warmN}...)`
        : `TF: ${SPR_DATA.tf || SPR_TF} · Scanned ${SPR_DATA.scanned || 0} stocks`;
    }

    var rows = SPR_TAB === "pre" ? pre : (SPR_TAB === "buy" ? buy : (SPR_TAB === "sell" ? sell : enter));
    if (!rows.length) {
      body.innerHTML = warmN > 0
        ? `<div class="spr-empty">Loading SP BOT (${esc(SPR_TF)})... ${SPR_DATA.scanned || 0}/${SPR_DATA.total_targets || 0} ready</div>`
        : `<div class="spr-empty">No stocks in this filter right now (${esc(SPR_TF)}).</div>`;
      return;
    }
    body.innerHTML = rows.map(function(it) {
      var rk = it.in_top20 ? `Top #${it.rank}` : `Rank #${it.rank}`;
      var pctCls = (it.pct || 0) >= 0 ? "up" : "down";
      var flipInfo = it.next_flip_price != null ? `${esc(it.next_flip_label || "Flip")} ₹${Number(it.next_flip_price).toLocaleString("en-IN")}` : "";
      var sigTime = it.entry_time && it.entry_time !== "-" ? ` · ${esc(it.trend || "")} @ ${esc(it.entry_time)}` : "";
      return `<div class="spr-row" data-sym="${esc(it.sym)}">
        <div>
          <div class="spr-sym">${esc(it.sym)} ${spBadgeHTML(it.sym)}</div>
          <div class="spr-sub">${rk} · ${esc(it.sector || "")}${sigTime}</div>
        </div>
        <div class="spr-num">
          <div>₹${Number(it.ltp || 0).toLocaleString("en-IN", {minimumFractionDigits: 2})}</div>
          <div class="${pctCls}">${pc(it.pct || 0)}</div>
        </div>
        <div class="spr-num">
          <div style="color:#fbbf24;font-weight:700">${it.gap_pct != null ? it.gap_pct + "% gap" : "–"}</div>
          <div class="muted" style="font-size:9.5px">${flipInfo}</div>
        </div>
      </div>`;
    }).join("");
    body.querySelectorAll(".spr-row[data-sym]").forEach(function(row) {
      row.addEventListener("click", function() {
        openChart(row.dataset.sym, SPR_TF, "SP BOT");
      });
    });
  }

  var sprWarmTimer = null;
  async function loadSpRadar(force) {
    try {
      var cfg = loadSpCfg();
      var q = new URLSearchParams({
        tf: SPR_TF,
        atr_mult: cfg.mult || "1.65",
        atr_period: cfg.atr || "10",
        target_mult: cfg.tgt || "1.9",
        top_n: "40",
        force: force ? "1" : "0",
      });
      var res = await fetch("/api/market-lab/sm/sp-radar?" + q.toString());
      if (!res.ok || res.redirected) {
        var b = $("sprBody");
        if (b) {
          b.innerHTML = res.status === 404
            ? `<div class="spr-empty">Server restart required (404): restart <code>app.py</code> so <code>/api/market-lab/sm/sp-radar</code> is active.</div>`
            : `<div class="spr-empty">SP Radar error (HTTP ${res.status}${res.redirected ? " · Login required" : ""}).</div>`;
        }
        return;
      }
      SPR_DATA = await res.json();
      renderSpRadar();
      if (D && !document.querySelector("#modal[style*=flex]")) tiles();
      if (SPR_DATA && Number(SPR_DATA.warming || 0) > 0) {
        clearTimeout(sprWarmTimer);
        sprWarmTimer = setTimeout(function() { loadSpRadar(true); }, 2500);
      }
    } catch (e) {
      var b = $("sprBody");
      if (b && !SPR_DATA) b.innerHTML = `<div class="spr-empty">SP Radar network error: ${esc(e && e.message ? e.message : "failed")}</div>`;
    }
  }

  var sprBtn = $("spradarBtn"), sprPanel = $("spradar"), sprClose = $("sprClose"), sprTfEl = $("sprTf"), sprRef = $("sprRefresh");
  if (sprBtn && sprPanel) {
    sprBtn.addEventListener("click", function() {
      var open = sprPanel.classList.toggle("open");
      sprBtn.classList.toggle("on", open);
      if (open) loadSpRadar(false);
    });
  }
  if (sprClose && sprPanel) {
    sprClose.addEventListener("click", function() {
      sprPanel.classList.remove("open");
      if (sprBtn) sprBtn.classList.remove("on");
    });
  }
  if (sprTfEl) {
    sprTfEl.value = SPR_TF;
    sprTfEl.addEventListener("change", function() {
      SPR_TF = sprTfEl.value || "15m";
      loadSpRadar(true);
    });
  }
  if (sprRef) {
    sprRef.addEventListener("click", function() { loadSpRadar(true); });
  }
  document.querySelectorAll(".spr-tab").forEach(function(tabBtn) {
    tabBtn.addEventListener("click", function() {
      SPR_TAB = tabBtn.dataset.tab || "pre";
      document.querySelectorAll(".spr-tab").forEach(function(b) { b.classList.toggle("on", b === tabBtn); });
      renderSpRadar();
    });
  });
  setTimeout(function() { loadSpRadar(false); }, 1800);
  setInterval(function() { loadSpRadar(false); }, 30000);
})();
