/* ATAS / NinjaTrader-style OrderFlow Pro Canvas Renderer */
(() => {
  const chartEl = document.getElementById('chart');
  const overlay = document.getElementById('overlay');
  const octx = overlay.getContext('2d');
  const domCanvas = document.getElementById('domCanvas');
  const dctx = domCanvas.getContext('2d');

  const symInput = document.getElementById('symInput');
  const loadBtn = document.getElementById('loadBtn');
  const modeBadge = document.getElementById('modeBadge');
  const statusText = document.getElementById('statusText');

  let currentSym = (new URLSearchParams(location.search).get('sym') || 'RELIANCE').toUpperCase();
  let currentTf = new URLSearchParams(location.search).get('tf') || '1m';
  symInput.value = currentSym;

  const chart = LightweightCharts.createChart(chartEl, {
    layout: {
      background: { color: '#0b0e14' },
      textColor: '#94a3b8',
      fontSize: 11,
    },
    grid: {
      vertLines: { color: 'rgba(30, 41, 59, 0.35)' },
      horzLines: { color: 'rgba(30, 41, 59, 0.35)' },
    },
    crosshair: { mode: LightweightCharts.CrosshairMode.Normal },
    rightPriceScale: {
      borderColor: '#1e293b',
      scaleMargins: { top: 0.08, bottom: 0.14 },
    },
    timeScale: {
      borderColor: '#1e293b',
      timeVisible: true,
      secondsVisible: false,
      rightOffset: 10,
    },
  });

  const candleSeries = chart.addCandlestickSeries({
    upColor: '#00c878',
    downColor: '#ef4444',
    borderUpColor: '#00c878',
    borderDownColor: '#ef4444',
    wickUpColor: '#00c878',
    wickDownColor: '#ef4444',
  });

  const vwapSeries = chart.addLineSeries({
    color: '#38bdf8',
    lineWidth: 1.5,
    priceLineVisible: false,
    lastValueVisible: false,
  });

  let state = {
    bars: [],
    hvnZones: [],
    absorptions: [],
    imbalances: [],
    domBins: [],
    liveDom: null,
    summary: {},
    mode: 'OHLCV',
  };

  function fmtVol(v) {
    const abs = Math.abs(v || 0);
    const s = v < 0 ? '-' : '';
    if (abs >= 1e7) return `${s}${(abs / 1e7).toFixed(1)}Cr`;
    if (abs >= 1e5) return `${s}${(abs / 1e5).toFixed(1)}L`;
    if (abs >= 1e3) return `${s}${(abs / 1e3).toFixed(1)}K`;
    return `${s}${Math.round(abs)}`;
  }

  function tfToSeconds(tf) {
    if (tf.endsWith('m')) return parseInt(tf, 10) * 60;
    if (tf.endsWith('h')) return parseInt(tf, 10) * 3600;
    return 60;
  }

  function computeFromBars(bars, liveSnap) {
    const n = bars.length;
    if (n === 0) return;

    let cumPV = 0;
    let cumV = 0;
    let cvd = 0;
    let totalBuy = 0;
    let totalSell = 0;
    const vwapData = [];
    const effVol = [];

    let lo = Infinity;
    let hi = -Infinity;
    for (let i = 0; i < n; i++) {
      const b = bars[i];
      if (b.low < lo) lo = b.low;
      if (b.high > hi) hi = b.high;
      const rng = Math.max(b.high - b.low, 1e-6);
      const v = b.volume > 0 ? b.volume : Math.round(rng * 100);
      effVol.push(v);

      const buyR = Math.max(0.05, Math.min(0.95, (b.close - b.low) / rng));
      const bv = b.buy_vol != null ? b.buy_vol : v * buyR;
      const sv = b.sell_vol != null ? b.sell_vol : v * (1 - buyR);
      totalBuy += bv;
      totalSell += sv;
      cvd += bv - sv;

      const tp = (b.high + b.low + b.close) / 3;
      cumPV += tp * v;
      cumV += v;
      vwapData.push({ time: b.time, value: cumV > 0 ? cumPV / cumV : b.close });
    }
    vwapSeries.setData(vwapData);

    // Build HVN Profile & DOM Liquidity Profile (44 fine bins so multiple HVN levels always show)
    const bins = 44;
    if (hi <= lo) hi = lo + 0.5;
    const step = (hi - lo) / bins;
    const binBuy = new Array(bins).fill(0);
    const binSell = new Array(bins).fill(0);
    const binFirst = new Array(bins).fill(n - 1);

    for (let i = 0; i < n; i++) {
      const b = bars[i];
      const rng = Math.max(b.high - b.low, 1e-6);
      const buyR = Math.max(0.05, Math.min(0.95, (b.close - b.low) / rng));
      const v = effVol[i];
      const s = Math.max(0, Math.min(bins - 1, Math.floor((b.low - lo) / step)));
      const e = Math.max(0, Math.min(bins - 1, Math.floor((b.high - lo) / step)));
      const cnt = Math.max(1, e - s + 1);
      for (let k = s; k <= e; k++) {
        binBuy[k] += (v * buyR) / cnt;
        binSell[k] += (v * (1 - buyR)) / cnt;
        if (i < binFirst[k]) binFirst[k] = i;
      }
    }

    const totals = binBuy.map((bv, k) => bv + binSell[k]);
    const avgBin = totals.reduce((a, b) => a + b, 0) / bins;
    const pocIdx = totals.indexOf(Math.max(...totals));
    const pocPrice = lo + (pocIdx + 0.5) * step;

    const rawPeaks = [];
    for (let k = 0; k < bins; k++) {
      if (totals[k] <= 0 || totals[k] < avgBin * 0.65) continue;
      const prevV = k > 0 ? totals[k - 1] : 0;
      const nextV = k < bins - 1 ? totals[k + 1] : 0;
      if (totals[k] < prevV || totals[k] < nextV) continue;
      const tot = totals[k];
      const dom = Math.round((Math.max(binBuy[k], binSell[k]) / Math.max(1, tot)) * 100);
      const mid = lo + (k + 0.5) * step;
      const halfH = step * 0.42;
      rawPeaks.push({
        bin: k,
        startTime: bars[binFirst[k]].time,
        low: mid - halfH,
        high: mid + halfH,
        mid,
        volume: tot,
        dominance: dom,
        bias: binBuy[k] >= binSell[k] ? 'buy' : 'sell',
      });
    }
    rawPeaks.sort((a, b) => b.volume - a.volume);
    let hvnZones = [];
    for (const pk of rawPeaks) {
      if (hvnZones.some((z) => Math.abs(z.bin - pk.bin) < 3)) continue;
      hvnZones.push(pk);
      if (hvnZones.length >= 6) break;
    }
    if (hvnZones.length < 3) {
      const sortedBins = totals
        .map((tot, k) => ({ k, tot }))
        .filter((x) => x.tot > 0)
        .sort((a, b) => b.tot - a.tot);
      for (const item of sortedBins) {
        if (hvnZones.some((z) => Math.abs(z.bin - item.k) < 3)) continue;
        const dom = Math.round((Math.max(binBuy[item.k], binSell[item.k]) / item.tot) * 100);
        const mid = lo + (item.k + 0.5) * step;
        const halfH = step * 0.42;
        hvnZones.push({
          bin: item.k,
          startTime: bars[binFirst[item.k]].time,
          low: mid - halfH,
          high: mid + halfH,
          mid,
          volume: item.tot,
          dominance: dom,
          bias: binBuy[item.k] >= binSell[item.k] ? 'buy' : 'sell',
        });
        if (hvnZones.length >= 6) break;
      }
    }

    // Heavy Absorption Bubbles (Volume spike + wick rejection)
    const absorptions = [];
    for (let i = 20; i < n; i++) {
      let sum20 = 0;
      for (let j = i - 20; j < i; j++) sum20 += effVol[j];
      const avg20 = sum20 / 20;
      if (avg20 <= 0 || effVol[i] < avg20 * 1.45) continue;

      const b = bars[i];
      const rng = Math.max(b.high - b.low, 1e-6);
      const lw = Math.min(b.open, b.close) - b.low;
      const uw = b.high - Math.max(b.open, b.close);
      const ratio = effVol[i] / avg20;

      if (lw >= rng * 0.32 && b.close >= b.open) {
        absorptions.push({
          time: b.time,
          price: b.low + lw * 0.25,
          side: 'bullish',
          volume: effVol[i],
          strength: ratio,
        });
      } else if (uw >= rng * 0.32 && b.close <= b.open) {
        absorptions.push({
          time: b.time,
          price: b.high - uw * 0.25,
          side: 'bearish',
          volume: effVol[i],
          strength: ratio,
        });
      }
    }

    const domBins = [];
    const lastClose = bars[n - 1].close;
    for (let k = 0; k < bins; k++) {
      const p = lo + (k + 0.5) * step;
      domBins.push({
        price: p,
        low: lo + k * step,
        high: lo + (k + 1) * step,
        vol: totals[k],
        buyVol: binBuy[k],
        sellVol: binSell[k],
        isPoc: k === pocIdx,
        side: p <= lastClose ? 'bid' : 'ask',
      });
    }

    let mode = 'OHLCV';
    let buyPct = totalBuy + totalSell > 0 ? (100 * totalBuy) / (totalBuy + totalSell) : 50;
    let bookImb = 0;
    let liveDom = null;
    if (liveSnap && liveSnap.mode === 'LIVE_BID_ASK' && liveSnap.tick_count > 0) {
      mode = `LIVE BID/ASK (${liveSnap.tick_count}t)`;
      if (liveSnap.hvn_zones?.length) {
        hvnZones = liveSnap.hvn_zones.slice(0, 7).map((z) => ({
          startTime: bars[0].time,
          low: z.low,
          high: z.high,
          mid: z.price,
          volume: z.volume,
          dominance: z.dominance_pct,
          bias: z.bias,
        }));
      }
      if (liveSnap.absorption?.length) {
        for (const ab of liveSnap.absorption) {
          absorptions.push({
            time: ab.time,
            price: ab.price,
            side: ab.side,
            volume: ab.volume,
            strength: 2.2,
          });
        }
      }
      buyPct = liveSnap.summary.buy_pct ?? buyPct;
      cvd = liveSnap.summary.cvd ?? cvd;
      bookImb = liveSnap.summary.book_imb ?? 0;
      liveDom = liveSnap.dom;
    }

    const lastVwap = vwapData[n - 1]?.value ?? lastClose;
    let checks = 0;
    if (lastClose > lastVwap) checks++;
    if (lastClose > pocPrice) checks++;
    if (buyPct > 50) checks++;
    if (cvd > 0) checks++;
    if (bookImb >= 0) checks++;

    state = {
      bars,
      hvnZones,
      absorptions: absorptions.slice(-35),
      domBins,
      liveDom,
      mode,
      summary: {
        buyPct,
        cvd,
        bookImb,
        poc: pocPrice,
        vwap: lastVwap,
        score: Math.round((checks / 5) * 100),
      },
    };
    updateHud();
    drawAll();
  }

  function updateHud() {
    const s = state.summary;
    modeBadge.textContent = state.mode;
    modeBadge.className = state.mode.startsWith('LIVE') ? 'badge live' : 'badge';

    const elBuy = document.getElementById('hudBuy');
    elBuy.textContent = `${(s.buyPct || 50).toFixed(1)}%`;
    elBuy.className = `hud-val ${s.buyPct >= 50 ? 'pos' : 'neg'}`;

    const elCvd = document.getElementById('hudCvd');
    elCvd.textContent = fmtVol(s.cvd || 0);
    elCvd.className = `hud-val ${s.cvd >= 0 ? 'pos' : 'neg'}`;

    const elBook = document.getElementById('hudBook');
    elBook.textContent = `${s.bookImb >= 0 ? '+' : ''}${(s.bookImb || 0).toFixed(1)}%`;
    elBook.className = `hud-val ${s.bookImb >= 0 ? 'pos' : 'neg'}`;

    document.getElementById('hudPoc').textContent = `${(s.poc || 0).toFixed(1)} / ${(s.vwap || 0).toFixed(1)}`;

    const elScore = document.getElementById('hudScore');
    elScore.textContent = `${s.score || 0}/100`;
    elScore.className = `hud-val ${s.score >= 60 ? 'pos' : 'amb'}`;
  }

  function resizeCanvases() {
    const dpr = window.devicePixelRatio || 1;
    const cw = chartEl.clientWidth;
    const ch = chartEl.clientHeight;
    overlay.width = cw * dpr;
    overlay.height = ch * dpr;
    overlay.style.width = `${cw}px`;
    overlay.style.height = `${ch}px`;
    octx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const dw = domCanvas.clientWidth;
    const dh = domCanvas.clientHeight;
    domCanvas.width = dw * dpr;
    domCanvas.height = dh * dpr;
    dctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function drawAll() {
    resizeCanvases();
    const cw = chartEl.clientWidth;
    const ch = chartEl.clientHeight;
    octx.clearRect(0, 0, cw, ch);

    const ts = chart.timeScale();
    const priceAxisWidth = 62;
    const plotRight = cw - priceAxisWidth;

    // 0. Draw Left-Edge Volume Profile Histogram (Buy vs Sell volume per price bin)
    if (state.domBins.length > 0) {
      const maxVp = Math.max(1, ...state.domBins.map((d) => d.vol));
      const vpMaxW = Math.min(90, plotRight * 0.14);
      for (const d of state.domBins) {
        const yTop = candleSeries.priceToCoordinate(d.high);
        const yBot = candleSeries.priceToCoordinate(d.low);
        if (yTop == null || yBot == null) continue;
        const y = Math.min(yTop, yBot);
        const h = Math.max(2, Math.abs(yBot - yTop) - 1);
        const totW = (d.vol / maxVp) * vpMaxW;
        const buyW = d.vol > 0 ? totW * (d.buyVol / d.vol) : 0;
        const sellW = totW - buyW;
        octx.fillStyle = d.isPoc ? 'rgba(245, 158, 11, 0.55)' : 'rgba(16, 185, 129, 0.25)';
        octx.fillRect(0, y, buyW, h);
        octx.fillStyle = d.isPoc ? 'rgba(245, 158, 11, 0.4)' : 'rgba(239, 68, 68, 0.25)';
        octx.fillRect(buyW, y, sellW, h);
      }
    }

    // 1. Draw HVN Horizontal Strips (ATAS style: #1 strongest in warm amber, others in clean slate-grey)
    state.hvnZones.forEach((z, idx) => {
      const yTop = candleSeries.priceToCoordinate(z.high);
      const yBot = candleSeries.priceToCoordinate(z.low);
      if (yTop == null || yBot == null) return;
      const xStart = Math.max(0, ts.timeToCoordinate(z.startTime) ?? 0);
      const h = Math.max(6, Math.abs(yBot - yTop));
      const y = Math.min(yTop, yBot);

      const isStrongest = idx === 0;
      octx.fillStyle = isStrongest ? 'rgba(245, 158, 11, 0.22)' : 'rgba(100, 116, 139, 0.18)';
      octx.fillRect(xStart, y, plotRight - xStart, h);

      octx.strokeStyle = isStrongest ? 'rgba(245, 158, 11, 0.65)' : 'rgba(148, 163, 184, 0.35)';
      octx.lineWidth = 1;
      octx.strokeRect(xStart, y, plotRight - xStart, h);

      octx.fillStyle = '#cbd5e1';
      octx.font = 'bold 10px monospace';
      octx.textAlign = 'right';
      octx.textBaseline = 'middle';
      octx.fillText(`${fmtVol(z.volume)} | ${z.dominance}%`, plotRight - 8, y + h / 2);
    });

    // 2. Draw Heavy Absorption Translucent Bubbles
    for (const ab of state.absorptions) {
      const x = ts.timeToCoordinate(ab.time);
      const y = candleSeries.priceToCoordinate(ab.price);
      if (x == null || y == null || x < 0 || x > plotRight) continue;

      const r = Math.min(22, Math.max(10, 8 + ab.strength * 3.5));
      const isBull = ab.side === 'bullish';

      octx.beginPath();
      octx.arc(x, y, r, 0, Math.PI * 2);
      octx.fillStyle = isBull ? 'rgba(16, 185, 129, 0.28)' : 'rgba(239, 68, 68, 0.28)';
      octx.fill();
      octx.lineWidth = 1.6;
      octx.strokeStyle = isBull ? '#34d399' : '#f87171';
      octx.stroke();

      octx.fillStyle = '#ffffff';
      octx.font = 'bold 10px monospace';
      octx.textAlign = 'center';
      octx.textBaseline = 'middle';
      octx.fillText(fmtVol(ab.volume), x, y);
    }

    // 3. Draw Right-Side DOM Depth Ladder aligned with Chart Y-axis
    const dw = domCanvas.clientWidth;
    const dh = domCanvas.clientHeight;
    dctx.clearRect(0, 0, dw, dh);

    dctx.fillStyle = '#64748b';
    dctx.font = 'bold 10px monospace';
    dctx.textAlign = 'center';
    dctx.fillText('DOM DEPTH', dw / 2, 14);

    if (state.liveDom && (state.liveDom.buy?.length || state.liveDom.sell?.length)) {
      const allLevels = [
        ...(state.liveDom.buy || []).map((b) => ({ ...b, side: 'bid' })),
        ...(state.liveDom.sell || []).map((s) => ({ ...s, side: 'ask' })),
      ];
      const maxQ = Math.max(1, ...allLevels.map((l) => l.quantity || 0));
      for (const lv of allLevels) {
        const y = candleSeries.priceToCoordinate(lv.price);
        if (y == null || y < 20 || y > dh - 10) continue;
        const barW = Math.max(4, ((lv.quantity || 0) / maxQ) * (dw - 14));
        dctx.fillStyle = lv.side === 'bid' ? 'rgba(16, 185, 129, 0.72)' : 'rgba(239, 68, 68, 0.72)';
        dctx.fillRect(4, y - 5, barW, 10);
        dctx.fillStyle = '#f8fafc';
        dctx.font = '9px monospace';
        dctx.textAlign = 'right';
        dctx.fillText(fmtVol(lv.quantity), dw - 4, y + 3);
      }
    } else if (state.domBins.length > 0) {
      const maxV = Math.max(1, ...state.domBins.map((d) => d.vol));
      for (const d of state.domBins) {
        const y = candleSeries.priceToCoordinate(d.price);
        if (y == null || y < 20 || y > dh - 10) continue;
        const barW = Math.max(2, (d.vol / maxV) * (dw - 10));
        dctx.fillStyle = d.side === 'bid' ? 'rgba(16, 185, 129, 0.55)' : 'rgba(239, 68, 68, 0.55)';
        dctx.fillRect(4, y - 3, barW, 6);
      }
    }
  }

  async function loadChart() {
    currentSym = (symInput.value || 'RELIANCE').trim().toUpperCase();
    statusText.textContent = `Loading ${currentSym} (${currentTf})...`;
    try {
      const [chartRes, liveRes] = await Promise.all([
        fetch(`/api/market-lab/sm/chart?sym=${encodeURIComponent(currentSym)}&tf=${encodeURIComponent(currentTf)}`),
        fetch(`/api/market-lab/sm/tick-orderflow?symbol=${encodeURIComponent(currentSym)}&tf=${tfToSeconds(currentTf)}`),
      ]);
      const chartJson = await chartRes.json();
      const liveJson = liveRes.ok ? await liveRes.json() : null;

      const rawBars = chartJson.bars || [];
      if (!rawBars.length) {
        statusText.textContent = `No bars for ${currentSym}`;
        return;
      }
      const bars = rawBars.map((b) => ({
        time: b.time,
        open: Number(b.open),
        high: Number(b.high),
        low: Number(b.low),
        close: Number(b.close),
        volume: Number(b.volume || 0),
      }));
      candleSeries.setData(bars);
      computeFromBars(bars, liveJson);
      statusText.textContent = `${currentSym} · ${currentTf} · ${bars.length} bars`;
    } catch (err) {
      statusText.textContent = `Error: ${err.message}`;
    }
  }

  document.querySelectorAll('.tf-btn').forEach((btn) => {
    if (btn.dataset.tf === currentTf) btn.classList.add('active');
    else btn.classList.remove('active');
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tf-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      currentTf = btn.dataset.tf;
      loadChart();
    });
  });

  loadBtn.addEventListener('click', loadChart);
  symInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') loadChart(); });

  chart.timeScale().subscribeVisibleLogicalRangeChange(() => requestAnimationFrame(drawAll));
  window.addEventListener('resize', () => {
    chart.resize(chartEl.clientWidth, chartEl.clientHeight);
    requestAnimationFrame(drawAll);
  });

  loadChart();
  setInterval(loadChart, 5000);
})();
