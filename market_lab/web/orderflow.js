(function () {
  const params = new URLSearchParams(window.location.search);
  if (params.get("theme") === "dark") {
    document.documentElement.classList.add("dark");
  }

  window.addEventListener("message", function (ev) {
    if (ev.data && ev.data.type === "SET_THEME") {
      document.documentElement.classList.toggle("dark", ev.data.theme === "dark");
    }
  });

  function esc(v) {
    return String(v == null ? "" : v).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function fmtPct(v) {
    if (v == null) return "—";
    const n = Number(v);
    const cls = n > 0 ? "up" : n < 0 ? "down" : "";
    return '<span class="' + cls + '">' + (n > 0 ? "+" : "") + n.toFixed(2) + "%</span>";
  }

  function fmtCr(v) {
    const n = Number(v || 0);
    return (n >= 0 ? "+" : "-") + "Rs " + Math.abs(Math.round(n)).toLocaleString("en-IN") + " cr";
  }

  let alertsEnabled = false;
  let viewMode = localStorage.getItem("of_view_mode") || "screener";
  let selectedSector = "ALL";
  let selectedSort = "setup";
  let lastSnapshot = null;
  let modalSymbol = null;

  function applyViewMode() {
    const isScreener = viewMode === "screener";
    document.getElementById("screener-section").classList.toggle("hidden", !isScreener);
    document.getElementById("grid-section").classList.toggle("hidden", isScreener);
    document.getElementById("view-screener-btn").classList.toggle("active", isScreener);
    document.getElementById("view-grid-btn").classList.toggle("active", !isScreener);
  }

  function renderSparkSvg(t) {
    const pts = t.spark || [];
    if (pts.length < 2) return '<svg class="spark" viewBox="0 0 96 38"></svg>';
    const minP = Math.min.apply(null, pts);
    const maxP = Math.max.apply(null, pts);
    const span = Math.max(maxP - minP, 0.05);
    const coords = pts
      .map(function (p, i) {
        const x = (i / (pts.length - 1)) * 92 + 2;
        const y = 34 - ((p - minP) / span) * 30;
        return x.toFixed(1) + "," + y.toFixed(1);
      })
      .join(" ");
    const stroke = t.bias === "BULL" ? "var(--up)" : "var(--down)";
    let vwapLine = "";
    if (t.vwap != null && t.vwap >= minP && t.vwap <= maxP) {
      const vy = (34 - ((t.vwap - minP) / span) * 30).toFixed(1);
      vwapLine = '<line x1="2" y1="' + vy + '" x2="94" y2="' + vy + '" stroke="var(--blue)" stroke-width="1" stroke-dasharray="2,2"/>';
    }
    return '<svg class="spark" viewBox="0 0 96 38">' + vwapLine + '<polyline fill="none" stroke="' + stroke + '" stroke-width="1.6" points="' + coords + '"/></svg>';
  }

  function renderSetupCards(containerId, items, biasLabel) {
    const el = document.getElementById(containerId);
    if (!items || !items.length) {
      el.innerHTML = '<div class="empty">No ' + biasLabel + " setups in this filter.</div>";
      return;
    }
    el.innerHTML = items
      .map(function (t) {
        const isBull = t.bias === "BULL";
        const pctStr = (t.pct >= 0 ? "+" : "") + Number(t.pct).toFixed(2) + "%";
        const obZone = t.ob ? Number(t.ob.bot).toFixed(1) + "-" + Number(t.ob.top).toFixed(1) : "—";
        return (
          '<div class="scard ' + (isBull ? "bull" : "bear") + '" data-sym="' + esc(t.sym) + '">' +
          '<div class="sc-top">' +
          '<div>' +
          '<div class="sc-sym">' + esc(t.sym) + ' <span class="badge ' + esc(t.ob_status) + '">' + esc(t.ob_status) + "</span></div>" +
          '<div class="sc-name">' + esc(t.name || t.sector || "NSE F&O") + "</div>" +
          '<div class="sc-ltp">Rs ' + Number(t.ltp).toFixed(2) + "</div>" +
          "</div>" +
          '<div style="display:flex;align-items:center;gap:8px">' +
          '<div class="sc-pct ' + (isBull ? "up" : "down") + '">' + pctStr + "</div>" +
          '<div class="score-ring" title="Setup Score (Flow + OB)">' + (t.setup_score || 0) + "</div>" +
          "</div>" +
          "</div>" +
          '<div class="sc-mid">' +
          '<div class="levels">' +
          '<div><div class="lbl">Support</div><div class="val">' + esc(t.support_label || "—") + "</div></div>" +
          '<div><div class="lbl">Zone</div><div class="val">' + esc(obZone) + "</div></div>" +
          '<div><div class="lbl">Resistance</div><div class="val">' + esc(t.resistance_label || "—") + "</div></div>" +
          "</div>" +
          renderSparkSvg(t) +
          "</div>" +
          '<div class="sc-foot">' +
          "<span>" + t.score + "/5 checks · Buy " + t.buy_pct + "%</span>" +
          "<span>" + fmtCr(t.net_flow_cr) + "</span>" +
          "</div>" +
          "</div>"
        );
      })
      .join("");

    el.querySelectorAll(".scard").forEach(function (card) {
      card.addEventListener("click", function () {
        const sym = card.getAttribute("data-sym");
        if (sym) openDetailModal(sym);
      });
    });
  }

  function renderSectorRotation(rot, io) {
    const rBox = document.getElementById("rotation-box");
    const leaving = (rot && rot.leaving) || [];
    const arriving = (rot && rot.arriving) || [];
    const netTotal = (rot && rot.net_total_cr) || 0;
    const maxAbs = Math.max(
      1,
      Math.max.apply(
        null,
        leaving.concat(arriving).map(function (s) {
          return Math.abs(s.net_cr || 0);
        })
      )
    );

    const leaveHtml = leaving.length
      ? leaving
          .map(function (s) {
            const w = Math.max(8, Math.round((Math.abs(s.net_cr) / maxAbs) * 100));
            return (
              '<div class="rot-row">' +
              '<div class="rot-row-top"><span>' + esc(s.sector) + '</span><span class="down">' + fmtCr(s.net_cr) + "</span></div>" +
              '<div class="rot-bar-wrap"><div class="rot-bar-fill leave" style="width:' + w + '%"></div></div>' +
              "</div>"
            );
          })
          .join("")
      : '<div class="muted" style="font-size:10.5px">No leaving sectors</div>';

    const arriveHtml = arriving.length
      ? arriving
          .map(function (s) {
            const w = Math.max(8, Math.round((Math.abs(s.net_cr) / maxAbs) * 100));
            return (
              '<div class="rot-row">' +
              '<div class="rot-row-top"><span>' + esc(s.sector) + '</span><span class="up">' + fmtCr(s.net_cr) + "</span></div>" +
              '<div class="rot-bar-wrap"><div class="rot-bar-fill arrive" style="width:' + w + '%"></div></div>' +
              "</div>"
            );
          })
          .join("")
      : '<div class="muted" style="font-size:10.5px">No arriving sectors</div>';

    rBox.innerHTML =
      '<div class="rot-grid">' +
      '<div class="rot-col"><div style="font-size:10px;color:var(--down);font-weight:700;text-transform:uppercase">Leaving</div>' + leaveHtml + "</div>" +
      '<div class="rot-center"><div class="k">Net Flow</div><div class="v ' + (netTotal >= 0 ? "up" : "down") + '">' + fmtCr(netTotal) + "</div></div>" +
      '<div class="rot-col"><div style="font-size:10px;color:var(--up);font-weight:700;text-transform:uppercase">Arriving</div>' + arriveHtml + "</div>" +
      "</div>";

    const tm = document.getElementById("treemap-box");
    const allSecs = (rot && rot.all_sectors) || [];
    tm.innerHTML = allSecs
      .map(function (s) {
        const cls = s.avg_pct >= 0 ? "up" : "down";
        return '<div class="tm-box ' + cls + '" data-sec="' + esc(s.sector) + '">' + esc(s.sector) + " " + (s.avg_pct >= 0 ? "+" : "") + s.avg_pct + "%</div>";
      })
      .join("");
    tm.querySelectorAll(".tm-box").forEach(function (box) {
      box.addEventListener("click", function () {
        const sec = box.getAttribute("data-sec");
        if (sec) {
          selectedSector = sec;
          document.getElementById("sector-sel").value = sec;
          loadAll();
        }
      });
    });

    const ioBox = document.getElementById("inflow-outflow-box");
    const inf = (io && io.inflow) || [];
    const outf = (io && io.outflow) || [];
    ioBox.innerHTML =
      '<div class="io-box">' +
      '<div class="io-head"><span class="up">INFLOW</span><span class="up">Rs ' + Math.round((io && io.total_inflow_cr) || 0).toLocaleString("en-IN") + " cr</span></div>" +
      inf
        .map(function (x) {
          return '<div class="io-row" data-sym="' + esc(x.sym) + '"><span><b>' + esc(x.sym) + '</b></span><span class="up">' + fmtCr(x.net_cr) + "</span></div>";
        })
        .join("") +
      "</div>" +
      '<div class="io-box">' +
      '<div class="io-head"><span class="down">OUTFLOW</span><span class="down">Rs ' + Math.round((io && io.total_outflow_cr) || 0).toLocaleString("en-IN") + " cr</span></div>" +
      outf
        .map(function (x) {
          return '<div class="io-row" data-sym="' + esc(x.sym) + '"><span><b>' + esc(x.sym) + '</b></span><span class="down">' + fmtCr(x.net_cr) + "</span></div>";
        })
        .join("") +
      "</div>";

    ioBox.querySelectorAll(".io-row").forEach(function (row) {
      row.addEventListener("click", function () {
        const sym = row.getAttribute("data-sym");
        if (sym) openDetailModal(sym);
      });
    });
  }

  function findStockBySym(sym) {
    if (!lastSnapshot) return null;
    const pool = []
      .concat((lastSnapshot.screener && lastSnapshot.screener.bullish) || [])
      .concat((lastSnapshot.screener && lastSnapshot.screener.bearish) || [])
      .concat(lastSnapshot.tiles || []);
    return pool.find(function (x) {
      return x.sym === sym;
    });
  }

  function openDetailModal(sym) {
    const t = findStockBySym(sym);
    if (!t) {
      window.parent.postMessage({ type: "OPEN_IN_SHOONYA_TERMINAL", symbol: sym, tf: "5m" }, "*");
      return;
    }
    modalSymbol = sym;
    const isBull = t.bias === "BULL";
    document.getElementById("mc-sym").textContent = t.sym + " · " + (t.sector || "NSE F&O");
    document.getElementById("mc-sub").textContent = (t.name || t.sym) + " · LTP Rs " + Number(t.ltp).toFixed(2);
    const pctEl = document.getElementById("mc-pct");
    pctEl.textContent = (t.pct >= 0 ? "+" : "") + Number(t.pct).toFixed(2) + "%";
    pctEl.className = "sc-pct " + (isBull ? "up" : "down");
    document.getElementById("mc-score").textContent = "Setup Score " + (t.setup_score || 0) + "/100";
    document.getElementById("mc-checks-title").textContent =
      t.score + " of 5 checks lean " + (isBull ? "bullish" : "bearish");

    const checks = [
      ["Price vs VWAP", t.signals.vwap, (t.vwap_dist_pct >= 0 ? "+" : "") + t.vwap_dist_pct + "% from VWAP"],
      ["Price vs POC", t.signals.poc, (t.poc_dist_pct >= 0 ? "+" : "") + t.poc_dist_pct + "% from busiest price"],
      ["Buy share", t.signals.buy, t.buy_pct + "% of volume was buying"],
      ["Volume delta", t.signals.cvd, fmtCr(t.net_flow_cr) + " net"],
      ["Order book", t.signals.book, (t.book_imb_pct >= 0 ? "+" : "") + t.book_imb_pct + "% bids vs offers"],
    ];
    document.getElementById("mc-checks").innerHTML = checks
      .map(function (c) {
        const icon = c[1] ? '<span class="' + (isBull ? "up" : "down") + '">✓</span>' : '<span class="muted">✕</span>';
        return '<div class="mc-chk"><span>' + icon + " " + esc(c[0]) + '</span><span><b>' + esc(c[2]) + "</b></span></div>";
      })
      .join("");

    const obZone = t.ob ? Number(t.ob.bot).toFixed(1) + " – " + Number(t.ob.top).toFixed(1) : "None";
    const vaRange = t.val != null && t.vah != null ? Number(t.val).toFixed(1) + " – " + Number(t.vah).toFixed(1) : "—";
    const obRows = [
      [(isBull ? "Bullish zone" : "Bearish zone"), obZone],
      ["Status", t.ob_status || "NONE"],
      ["Distance from price", t.ob_dist_pct != null ? t.ob_dist_pct + "%" : "—"],
      ["Impulse that left it", (t.ob_impulse || 1.5) + "x a usual candle"],
      ["POC · VWAP", (t.poc != null ? t.poc : "—") + " · " + (t.vwap != null ? t.vwap : "—")],
      ["Value area", vaRange],
    ];
    document.getElementById("mc-ob-rows").innerHTML = obRows
      .map(function (r) {
        return '<div class="mc-kv"><span class="muted">' + esc(r[0]) + "</span><span><b>" + esc(r[1]) + "</b></span></div>";
      })
      .join("");

    document.getElementById("detail-modal").classList.add("open");
  }

  function closeDetailModal() {
    document.getElementById("detail-modal").classList.remove("open");
    modalSymbol = null;
  }

  function renderFunnel(f, demo, allCount) {
    const pill = document.getElementById("mode-pill");
    pill.textContent = demo ? "Demo Fixture (Warming Feed)" : "Live NSE " + (allCount || f.total) + " F&O";
    pill.className = "pill " + (demo ? "demo" : "live");

    const cards = [
      { k: "1. LTP > VWAP", v: f.vwap_bull + "/" + f.total, sub: "Above session VWAP" },
      { k: "2. LTP > POC", v: f.poc_bull + "/" + f.total, sub: "Above Point of Control" },
      { k: "3. Buy% > 50", v: f.buy_bull + "/" + f.total, sub: "Aggressive buy flow" },
      { k: "4. CVD > 0", v: f.cvd_bull + "/" + f.total, sub: "Positive cumulative delta" },
      { k: "5. Book Imb > 0", v: f.book_bull + "/" + f.total, sub: "Short-window bid edge" },
      { k: "Confluence >= 3", v: '<span class="up">' + f.buying + '</span> / <span class="down">' + f.selling + "</span>", sub: "Buying vs Selling" },
    ];
    document.getElementById("funnel").innerHTML = cards
      .map(function (c) {
        return '<div class="fcard"><div class="k">' + c.k + '</div><div class="v">' + c.v + '</div><div class="sub">' + c.sub + "</div></div>";
      })
      .join("");
  }

  function renderTiles(tiles, allCount) {
    document.getElementById("tile-meta").textContent = "Showing " + tiles.length + " of " + allCount + " stocks";
    const el = document.getElementById("tiles");
    if (!tiles.length) {
      el.innerHTML = '<div class="empty">No order-flow tiles available yet.</div>';
      return;
    }

    el.innerHTML = tiles
      .map(function (t) {
        const isBull = t.bias === "BULL";
        const pctCls = t.pct >= 0 ? "up" : "down";
        const sigs = [
          ["VWAP", t.signals.vwap],
          ["POC", t.signals.poc],
          ["BUY%", t.signals.buy],
          ["CVD", t.signals.cvd],
          ["BOOK", t.signals.book],
        ]
          .map(function (s) {
            return '<span class="sig ' + (isBull ? "" : "bear ") + (s[1] ? "ok" : "") + '">' + s[0] + "</span>";
          })
          .join("");

        const prof = (t.profile || []).slice(-8).reverse();
        const profHtml = prof
          .map(function (p) {
            const bw = Math.round((p.buy || 0) * 100);
            const sw = Math.round((p.sell || 0) * 100);
            return (
              '<div class="vp-row ' + (p.is_poc ? "poc" : "") + '">' +
              "<span>" + p.price.toFixed(1) + (p.is_poc ? " *" : "") + "</span>" +
              '<div class="vp-bar"><div class="vp-buy" style="width:' + bw + '%"></div><div class="vp-sell" style="width:' + sw + '%"></div></div>' +
              "</div>"
            );
          })
          .join("");

        const obLabel = t.ob_status && t.ob_status !== "NONE" ? '<span class="badge ' + esc(t.ob_status) + '">' + esc(t.ob_status) + "</span>" : "";
        const obRange = t.ob ? "OB: " + Number(t.ob.bot).toFixed(1) + "-" + Number(t.ob.top).toFixed(1) : "No active OB";

        return (
          '<div class="tile ' + (isBull ? "bull" : "bear") + '" data-sym="' + esc(t.sym) + '">' +
          '<div class="t-top">' +
          '<div><div class="t-sym">' + esc(t.sym) + '</div><div class="t-sec">' + esc(t.sector || "NSE F&O") + "</div></div>" +
          '<div class="t-px"><div class="t-ltp">Rs ' + Number(t.ltp).toFixed(2) + '</div><div class="t-pct ' + pctCls + '">' + (t.pct >= 0 ? "+" : "") + Number(t.pct).toFixed(2) + "%</div></div>" +
          "</div>" +
          '<div class="badges"><span class="badge">' + esc(t.bias) + " " + t.score + "/5</span>" + obLabel + "</div>" +
          '<div class="sigs">' + sigs + "</div>" +
          '<div class="vp">' + profHtml + "</div>" +
          '<div class="t-foot"><span>POC ' + (t.poc != null ? t.poc : "—") + " · Buy " + t.buy_pct + '%</span><span>' + esc(obRange) + "</span></div>" +
          "</div>"
        );
      })
      .join("");

    el.querySelectorAll(".tile").forEach(function (card) {
      card.addEventListener("click", function () {
        const sym = card.getAttribute("data-sym");
        if (sym) openDetailModal(sym);
      });
    });
  }

  function renderEdge(data) {
    const body = document.getElementById("edge-body");
    const alerts = data.alerts || [];
    const st = data.stats || {};
    const w5 = st.ret_5m && st.ret_5m.win_pct != null ? st.ret_5m.win_pct + "% win (" + st.ret_5m.count + ")" : "waiting";
    const w15 = st.ret_15m && st.ret_15m.win_pct != null ? st.ret_15m.win_pct + "% win" : "—";
    document.getElementById("edge-meta").textContent = "+5m: " + w5 + " · +15m: " + w15;

    if (!alerts.length) {
      body.innerHTML = '<tr><td colspan="10" class="empty">Waiting for live 4/5 or 5/5 Order-Block confluence alerts during market hours.</td></tr>';
      return;
    }

    body.innerHTML = alerts
      .map(function (a) {
        return (
          "<tr>" +
          "<td>" + esc(a.created_ist) + "</td>" +
          "<td><b>" + esc(a.sym) + "</b></td>" +
          '<td class="' + (a.bias === "BULL" ? "up" : "down") + '">' + esc(a.bias) + "</td>" +
          '<td><span class="badge ' + esc(a.ob_status) + '">' + esc(a.ob_status) + "</span></td>" +
          "<td>" + a.score + "/5</td>" +
          "<td>Rs " + Number(a.entry_price).toFixed(2) + "</td>" +
          "<td>" + fmtPct(a.ret_5m) + "</td>" +
          "<td>" + fmtPct(a.ret_15m) + "</td>" +
          "<td>" + fmtPct(a.ret_30m) + "</td>" +
          "<td>" + fmtPct(a.ret_60m) + "</td>" +
          "</tr>"
        );
      })
      .join("");
  }

  function populateSectors(sectors, allCount) {
    const sel = document.getElementById("sector-sel");
    const prev = selectedSector;
    const opts = ['<option value="ALL">All sectors (' + (allCount || 0) + ")</option>"];
    (sectors || []).forEach(function (s) {
      opts.push('<option value="' + esc(s.name) + '">' + esc(s.name) + " (" + s.count + ")</option>");
    });
    sel.innerHTML = opts.join("");
    sel.value = prev;
  }

  function updateAlertBtn(on) {
    alertsEnabled = !!on;
    const btn = document.getElementById("alerts-btn");
    btn.textContent = "TG/WA Alerts: " + (alertsEnabled ? "ON" : "OFF");
    btn.className = "btn" + (alertsEnabled ? " on" : "");
  }

  function showStatusError(msg) {
    const pill = document.getElementById("mode-pill");
    pill.textContent = msg;
    pill.className = "pill demo";
    document.getElementById("tiles").innerHTML = '<div class="empty">' + esc(msg) + "</div>";
  }

  async function fetchJsonSafe(url) {
    const res = await fetch(url, { credentials: "include" });
    const text = await res.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch (_) {
      throw new Error("Non-JSON response (" + res.status + ") from " + url);
    }
    if (!res.ok) {
      throw new Error((data && data.error) || "HTTP " + res.status);
    }
    return data;
  }

  async function loadAll() {
    try {
      const qs =
        "?limit=20&sector=" +
        encodeURIComponent(selectedSector) +
        "&sort=" +
        encodeURIComponent(selectedSort);
      const ofData = await fetchJsonSafe("/api/market-lab/sm/orderflow" + qs);
      lastSnapshot = ofData;
      populateSectors(ofData.sectors, ofData.all_count);

      const scr = ofData.screener || {};
      document.getElementById("bull-pill").textContent = "Bullish " + (scr.bull_count || 0);
      document.getElementById("bear-pill").textContent = "Bearish " + (scr.bear_count || 0);
      document.getElementById("bull-sub").textContent = (scr.bull_count || 0) + " total";
      document.getElementById("bear-sub").textContent = (scr.bear_count || 0) + " total";

      renderFunnel(ofData.funnel, ofData.demo, ofData.all_count);
      renderSetupCards("bull-cards", scr.bullish || [], "bullish");
      renderSetupCards("bear-cards", scr.bearish || [], "bearish");
      renderSectorRotation(ofData.sector_rotation, ofData.inflow_outflow);
      renderTiles(ofData.tiles || [], ofData.filtered_count || ofData.all_count || 0);
      updateAlertBtn(ofData.alerts_enabled);
    } catch (e) {
      console.error("OrderFlow load error:", e);
      showStatusError("Order-Flow error: " + (e && e.message ? e.message : "Request failed"));
    }

    try {
      const erData = await fetchJsonSafe("/api/market-lab/sm/edge-report?limit=25");
      renderEdge(erData);
    } catch (e) {
      console.error("EdgeReport load error:", e);
      document.getElementById("edge-body").innerHTML =
        '<tr><td colspan="10" class="empty">Edge Report unavailable: ' + esc(e && e.message ? e.message : "Error") + "</td></tr>";
    }
  }

  document.getElementById("view-screener-btn").addEventListener("click", function () {
    viewMode = "screener";
    localStorage.setItem("of_view_mode", viewMode);
    applyViewMode();
  });
  document.getElementById("view-grid-btn").addEventListener("click", function () {
    viewMode = "grid";
    localStorage.setItem("of_view_mode", viewMode);
    applyViewMode();
  });
  document.getElementById("sector-sel").addEventListener("change", function (e) {
    selectedSector = e.target.value || "ALL";
    loadAll();
  });
  document.getElementById("sort-sel").addEventListener("change", function (e) {
    selectedSort = e.target.value || "setup";
    loadAll();
  });
  document.getElementById("mc-close").addEventListener("click", closeDetailModal);
  document.getElementById("detail-modal").addEventListener("click", function (e) {
    if (e.target === this) closeDetailModal();
  });
  document.getElementById("mc-open-chart").addEventListener("click", function () {
    if (modalSymbol) {
      window.parent.postMessage({ type: "OPEN_IN_SHOONYA_TERMINAL", symbol: modalSymbol, tf: "5m" }, "*");
    }
    closeDetailModal();
  });

  document.getElementById("refresh-btn").addEventListener("click", loadAll);
  document.getElementById("alerts-btn").addEventListener("click", async function () {
    try {
      const csrfRes = await fetch("/auth/csrf-token", { credentials: "include" });
      const csrfData = csrfRes.ok ? await csrfRes.json() : {};
      const headers = { "Content-Type": "application/json" };
      if (csrfData.csrf_token) {
        headers["X-CSRFToken"] = csrfData.csrf_token;
      }
      const res = await fetch("/api/market-lab/sm/alerts/toggle", {
        method: "POST",
        credentials: "include",
        headers: headers,
        body: JSON.stringify({ enabled: !alertsEnabled }),
      });
      if (res.ok) {
        const d = await res.json();
        updateAlertBtn(d.alerts_enabled);
      }
    } catch (e) {
      console.error("Alert toggle error:", e);
    }
  });

  applyViewMode();
  loadAll();
  setInterval(loadAll, 5000);
})();
