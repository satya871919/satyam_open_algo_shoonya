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

  let alertsEnabled = false;

  function renderFunnel(f, demo) {
    const pill = document.getElementById("mode-pill");
    pill.textContent = demo ? "Demo Fixture (Warming Feed)" : "Live NSE 218 F&O";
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
        if (sym) {
          window.parent.postMessage({ type: "OPEN_IN_SHOONYA_TERMINAL", symbol: sym, tf: "5m" }, "*");
        }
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
      const ofData = await fetchJsonSafe("/api/market-lab/sm/orderflow?limit=20");
      renderFunnel(ofData.funnel, ofData.demo);
      renderTiles(ofData.tiles || [], ofData.all_count || 0);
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

  loadAll();
  setInterval(loadAll, 5000);
})();
