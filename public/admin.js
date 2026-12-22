/* Admin dashboard: audit counts per day / week / month / year,
   scheduled runs, report downloads and recent activity.
   The page needs the normal sign-in; the data needs the admin password. */
(function () {
  "use strict";

  const $ = id => document.getElementById(id);
  const lockBox = $("adminLock");
  const content = $("adminContent");
  const lockButton = $("adminLockButton");
  const tooltip = $("adminTooltip");

  let stats = null;
  let period = "month";
  let unit = "day";

  const PERIOD_LABELS = { today: "today", week: "this week", month: "this month", year: "this year", all: "since the log started" };
  const UNIT_LABELS = { day: "last 30 days", week: "last 12 weeks", month: "last 12 months", year: "by year" };
  const FORMAT_LABELS = { "xlsx-tabs": "Excel (split tabs)", "xlsx-single": "Excel (single sheet)", csv: "CSV" };

  function esc(value) {
    return String(value ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
  }

  function fmtDate(iso, withTime = true) {
    if (!iso) return "–";
    try {
      return new Intl.DateTimeFormat("en-IN", {
        timeZone: stats?.timezone || "Asia/Kolkata",
        day: "numeric", month: "short", year: "numeric",
        ...(withTime ? { hour: "numeric", minute: "2-digit" } : {})
      }).format(new Date(iso));
    } catch {
      return iso;
    }
  }

  function fmtDuration(sec) {
    if (sec == null) return "–";
    if (sec < 60) return `${sec} s`;
    return `${Math.floor(sec / 60)} min ${sec % 60} s`;
  }

  const svgIcon = paths => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
  const ICON = {
    audit: svgIcon('<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/>'),
    alert: svgIcon('<path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4"/><path d="M12 17h.01"/>'),
    mail: svgIcon('<rect x="2" y="4" width="20" height="16" rx="2"/><path d="m22 7-10 6L2 7"/>'),
    download: svgIcon('<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/><path d="M12 15V3"/>'),
    clock: svgIcon('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'),
    calendar: svgIcon('<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>'),
    play: svgIcon('<path d="M7 4.5v15l12-7.5z"/>'),
    pencil: svgIcon('<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>'),
    stop: svgIcon('<rect x="6" y="6" width="12" height="12" rx="2"/>'),
    dot: svgIcon('<circle cx="12" cy="12" r="2"/>')
  };

  function ago(iso) {
    const sec = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
    if (sec < 60) return "just now";
    if (sec < 3600) return `${Math.floor(sec / 60)} min ago`;
    if (sec < 86400) return `${Math.floor(sec / 3600)} h ago`;
    const d = Math.floor(sec / 86400);
    return `${d} day${d === 1 ? "" : "s"} ago`;
  }

  function fmtClock(iso) {
    try {
      return new Intl.DateTimeFormat("en-IN", { timeZone: stats?.timezone || "Asia/Kolkata", hour: "numeric", minute: "2-digit" }).format(new Date(iso));
    } catch { return ""; }
  }

  function dayKey(value) {
    try {
      return new Intl.DateTimeFormat("en-CA", { timeZone: stats?.timezone || "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(value));
    } catch { return String(value).slice(0, 10); }
  }

  function dayLabel(iso) {
    const key = dayKey(iso);
    if (key === dayKey(Date.now())) return "Today";
    if (key === dayKey(Date.now() - 864e5)) return "Yesterday";
    try {
      return new Intl.DateTimeFormat("en-IN", { timeZone: stats?.timezone || "Asia/Kolkata", weekday: "short", day: "numeric", month: "short", year: "numeric" }).format(new Date(iso));
    } catch { return key; }
  }

  async function api(path, options) {
    const response = await fetch(path, { cache: "no-store", ...options });
    let data = {};
    try { data = await response.json(); } catch {}
    if (response.status === 401) {
      window.location.replace(`/login?next=${encodeURIComponent("/admin")}`);
      throw new Error("Please sign in.");
    }
    return { response, data };
  }

  /* ---------- Lock / unlock ---------- */

  const lockCard = $("adminLockCard");
  const pwInput = $("adminPassword");
  const pwWrap = $("adminPwWrap");
  const messageEl = $("adminLoginMessage");
  const unlockButton = $("adminUnlockButton");
  const unlockText = $("adminUnlockText");

  // kind: "" = error (red), "info" = calm confirmation, "warn" = caution
  function setMessage(text, kind) {
    messageEl.textContent = text || "";
    messageEl.className = "admin-message" + (kind ? ` is-${kind}` : "");
    pwWrap.classList.toggle("is-invalid", !kind && Boolean(text));
  }

  function showLocked(message, kind) {
    content.hidden = true;
    lockBox.hidden = false;
    lockButton.hidden = true;
    pwInput.value = "";
    if (message) setMessage(message, kind);
    else setMessage("");
    setTimeout(() => pwInput.focus(), 50);
  }

  function fail(text) {
    setMessage(text);
    lockCard.classList.remove("shake");
    void lockCard.offsetWidth;
    lockCard.classList.add("shake");
    pwInput.select();
  }

  $("adminTogglePassword").addEventListener("click", () => {
    const toggle = $("adminTogglePassword");
    const show = pwInput.type === "password";
    pwInput.type = show ? "text" : "password";
    toggle.setAttribute("aria-pressed", String(show));
    toggle.setAttribute("aria-label", show ? "Hide password" : "Show password");
    pwInput.focus();
  });

  // Warn when Caps Lock is on (a common reason for "wrong password").
  function checkCaps(event) {
    if (!event.getModifierState) return;
    if (event.getModifierState("CapsLock")) {
      setMessage("Caps Lock is on.", "warn");
    } else if (messageEl.classList.contains("is-warn")) {
      setMessage("");
    }
  }
  pwInput.addEventListener("keydown", checkCaps);
  pwInput.addEventListener("keyup", checkCaps);
  pwInput.addEventListener("input", () => {
    if (messageEl.textContent && !messageEl.classList.contains("is-warn")) setMessage("");
  });

  $("adminLoginForm").addEventListener("submit", async event => {
    event.preventDefault();
    if (!pwInput.value) {
      fail("Enter the admin password.");
      return;
    }
    unlockButton.disabled = true;
    unlockButton.classList.add("is-loading");
    unlockText.textContent = "Unlocking…";
    setMessage("");
    try {
      const { response, data } = await api("/api/admin/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: pwInput.value })
      });
      if (!response.ok) throw new Error(data.error || "Could not unlock.");
      pwInput.value = "";
      await loadStats();
    } catch (error) {
      fail(error.message);
    } finally {
      unlockButton.disabled = false;
      unlockButton.classList.remove("is-loading");
      unlockText.textContent = "Unlock admin";
    }
  });

  lockButton.addEventListener("click", async () => {
    await api("/api/admin/logout", { method: "POST" }).catch(() => {});
    stats = null;
    showLocked("Admin locked. Enter the password to unlock it again.", "info");
  });

  // Leaving the admin dashboard locks it again: the admin session ends
  // (the normal sign-in stays), so coming back asks for the admin password.
  {
    document.addEventListener("click", event => {
      const backLink = event.target.closest && event.target.closest(".admin-back-link");
      if (!backLink) return;
      const logout = fetch("/api/admin/logout", { method: "POST", cache: "no-store", keepalive: true }).catch(() => {});
      const plainClick = event.button === 0 && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey;
      if (!plainClick) return; // opened in a new tab or window: the logout request is still sent
      event.preventDefault();
      const target = backLink.href;
      // Go to the dashboard once the admin session has ended (at most 1.5 s wait).
      Promise.race([logout, new Promise(resolve => setTimeout(resolve, 1500))])
        .then(() => window.location.assign(target));
    });
  }

  /* ---------- Load ---------- */

  async function loadStats() {
    const { response, data } = await api("/api/admin/stats");
    if (response.status === 403) return showLocked(data.error === "Admin password required." ? "" : data.error);
    if (!response.ok) {
      showLocked();
      $("adminLoginMessage").textContent = data.error || "The statistics could not be loaded.";
      return;
    }
    stats = data;
    lockBox.hidden = true;
    content.hidden = false;
    lockButton.hidden = false;
    render();
  }

  async function init() {
    const { data } = await api("/api/admin/session");
    if (!data.enabled) {
      showLocked();
      lockCard.classList.add("is-off");
      $("adminLockIntro").textContent = "The admin dashboard is turned off. Set ADMIN_PASSWORD (in the .env file when running locally, or in the project's environment variables on Vercel) and restart or redeploy.";
      $("adminLoginForm").hidden = true;
      return;
    }
    if (!data.unlocked) return showLocked();
    await loadStats();
  }

  /* ---------- Render ---------- */

  function render() {
    $("adminSince").textContent = stats.logStartedAt
      ? `Counting since ${fmtDate(stats.logStartedAt, false)} · times in ${stats.timezone === "Asia/Kolkata" ? "India time (IST)" : stats.timezone} · updated ${fmtDate(stats.generatedAt)}`
      : "No activity yet. Counts start with the next audit.";
    syncPills();
    renderHero();
    renderTiles();
    renderAuditChart();
    renderDownloads();
    renderSchedule();
    renderFindings();
    renderRecent();
  }

  function syncPills() {
    document.querySelectorAll("#periodPills button").forEach(b => b.classList.toggle("is-active", b.dataset.period === period));
    document.querySelectorAll("#unitPills button").forEach(b => b.classList.toggle("is-active", b.dataset.unit === unit));
  }

  // Tiny trend line for a tile: the last 14 days of one daily number.
  function sparkline(key) {
    const days = ((stats.series && stats.series.day) || []).slice(-14).map(b => Number(b[key]) || 0);
    if (days.length < 2 || !days.some(n => n > 0)) return "";
    const w = 96, h = 26, max = Math.max(...days, 1);
    const pts = days.map((n, i) => [Math.round((i / (days.length - 1)) * w * 10) / 10, Math.round((h - 3 - (n / max) * (h - 6)) * 10) / 10]);
    const line = pts.map(p => p.join(",")).join(" ");
    const area = `0,${h} ${line} ${w},${h}`;
    return `<svg class="admin-spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true"><polygon points="${area}" class="spark-area"/><polyline points="${line}" class="spark-line"/><circle cx="${pts[pts.length - 1][0]}" cy="${pts[pts.length - 1][1]}" r="2.4" class="spark-dot"/></svg>`;
  }

  function renderHero() {
    const latest = (stats.recent || []).find(i => i.event === "audit" && i.data && i.data.status !== "failed");
    const latestAny = (stats.recent || []).find(i => i.event === "audit");
    const chips = [];
    let tone = "is-idle", text = "No audits yet";
    if (latest) {
      const d = latest.data;
      const expired = Number(d.expired) || 0;
      const broken = Number(d.linkIssues) || 0;
      if (latestAny && latestAny.data.status === "failed") {
        tone = "is-bad"; text = "Last audit failed";
      } else if (expired || broken) {
        tone = "is-warn";
        text = [expired ? `${expired} expired` : "", broken ? `${broken} broken link${broken === 1 ? "" : "s"}` : ""].filter(Boolean).join(" · ") + " in the latest audit";
      } else {
        tone = "is-good"; text = "All clear · latest audit found no issues";
      }
    }
    chips.push(`<span class="hero-health ${tone}"><i></i>${esc(text)}</span>`);
    const sc = stats.schedule && stats.schedule.current;
    chips.push(sc
      ? `<span class="hero-chip">${ICON.calendar}Next scheduled run ${esc(fmtDate(sc.nextRunAt))}</span>`
      : `<span class="hero-chip is-muted">${ICON.calendar}No schedule saved</span>`);
    $("heroChips").innerHTML = chips.join("");

    $("heroLast").innerHTML = latest
      ? `<span class="hero-last-label">Latest audit</span>
         <div class="hero-last-main"><strong>${latest.data.runId ? `#${esc(latest.data.runId)}` : "–"}</strong><span>${esc(latest.data.total ?? "?")} events</span></div>
         <span class="hero-last-meta">${esc(ago(latest.at))} · ${latest.data.kind === "scheduled" ? "Scheduled" : "Manual"}</span>`
      : `<span class="hero-last-label">Latest audit</span><div class="hero-last-main"><span>Nothing yet</span></div>`;
  }

  // Count a number up from 0 (display only; always ends on the exact value).
  function countUp(el, target) {
    if (!Number.isFinite(target) || window.matchMedia("(prefers-reduced-motion: reduce)").matches || target === 0) { el.textContent = String(target); return; }
    const start = performance.now(), dur = 650;
    const step = now => {
      const t = Math.min(1, (now - start) / dur);
      el.textContent = String(Math.round(target * (1 - Math.pow(1 - t, 3))));
      if (t < 1) requestAnimationFrame(step); else el.textContent = String(target);
    };
    requestAnimationFrame(step);
  }

  function tile(label, value, sub = "", tone = "", sparkKey = "", icon = "audit", key = "") {
    return `<div class="admin-tile t-${key} ${tone}">
      <div class="tile-top"><span class="tile-ico">${ICON[icon]}</span><span class="admin-tile-label">${esc(label)}</span></div>
      <strong${typeof value === "number" ? ` data-count="${value}"` : ""}>${esc(value)}</strong>
      ${sub ? `<em>${sub}</em>` : ""}${sparkKey ? sparkline(sparkKey) : ""}</div>`;
  }

  function renderTiles() {
    const p = stats.periods[period];
    const s = stats.schedule.counts[period];
    const formats = Object.entries(p.downloadsByFormat || {})
      .map(([f, n]) => `${esc(FORMAT_LABELS[f] || f)} ${n}`).join(" · ");
    $("adminTiles").innerHTML = [
      tile("Audits done", p.audits, `${p.manual} manual · ${p.scheduled} scheduled`, "", "audits", "audit", "audits"),
      tile("Failed audits", p.failed, p.failed ? "Could not read the page" : "None", p.failed ? "is-bad" : "", "failed", "alert", "failed"),
      tile("Emails sent", p.emailsSent, p.emailFailures ? `${p.emailFailures} email step${p.emailFailures === 1 ? "" : "s"} failed` : "One per recipient", p.emailFailures ? "is-bad" : "", "emailsSent", "mail", "emails"),
      tile("Report downloads", p.downloads, formats || "Excel and CSV from the dashboard", "", "downloads", "download", "downloads"),
      tile("Average audit time", fmtDuration(p.avgDurationSec), "Completed audits", "", "", "clock", "time"),
      tile("Scheduled runs", s.due ? `${s.ran} of ${s.due}` : "0", s.due ? `${s.missed} missed${s.failed ? ` · ${s.failed} failed` : ""}` : "None due", s.missed ? "is-bad" : "", "", "calendar", "sched")
    ].join("");
    document.querySelectorAll("#adminTiles strong[data-count]").forEach(el => countUp(el, Number(el.dataset.count)));
    $("schedulePeriodNote").textContent = PERIOD_LABELS[period];
  }

  /* ---------- Bar charts (SVG) ---------- */

  function niceMax(value) {
    if (value <= 4) return Math.max(1, value);
    const step = Math.pow(10, Math.floor(Math.log10(value)));
    for (const m of [1, 2, 2.5, 5, 10]) if (m * step >= value) return m * step;
    return value;
  }

  // series: [{ key, color class }]; buckets: [{ label, values: {key: n}, tip }]
  function barChart(container, buckets, series, { height = 220 } = {}) {
    const width = Math.max(280, container.clientWidth || 600);
    const pad = { top: 12, right: 8, bottom: 26, left: 30 };
    const plotW = width - pad.left - pad.right;
    const plotH = height - pad.top - pad.bottom;
    const totals = buckets.map(b => series.reduce((n, s) => n + (b.values[s.key] || 0), 0));
    const max = niceMax(Math.max(0, ...totals));
    const ticks = max <= 4 ? max : 4;
    const slot = plotW / buckets.length;
    const barW = Math.max(3, Math.min(28, slot * 0.62));
    const y = v => pad.top + plotH - (v / max) * plotH;
    const labelEvery = Math.ceil(buckets.length / Math.max(1, Math.floor(plotW / 54)));

    let svg = `<svg class="admin-svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="Bar chart">`;
    for (let i = 0; i <= ticks; i++) {
      const v = (max / ticks) * i;
      const yy = y(v);
      svg += `<line class="grid" x1="${pad.left}" x2="${width - pad.right}" y1="${yy}" y2="${yy}"/>`;
      svg += `<text class="axis" x="${pad.left - 6}" y="${yy + 4}" text-anchor="end">${Number.isInteger(v) ? v : v.toFixed(1)}</text>`;
    }

    buckets.forEach((b, i) => {
      const cx = pad.left + slot * i + slot / 2;
      const x = cx - barW / 2;
      let base = 0;
      const drawn = series.filter(s => (b.values[s.key] || 0) > 0);
      drawn.forEach((s, j) => {
        const v = b.values[s.key];
        const top = y(base + v);
        const bottom = y(base);
        const gap = j > 0 ? 2 : 0; // 2px surface gap between stacked segments
        const h = Math.max(1, bottom - top - gap);
        const isTop = j === drawn.length - 1;
        const r = isTop ? Math.min(4, barW / 2, h) : 0;
        // Rounded top only on the top segment, square at the baseline.
        svg += r
          ? `<path class="bar ${s.cls}" d="M${x},${top + h} V${top + r} Q${x},${top} ${x + r},${top} H${x + barW - r} Q${x + barW},${top} ${x + barW},${top + r} V${top + h} Z"/>`
          : `<rect class="bar ${s.cls}" x="${x}" y="${top}" width="${barW}" height="${h}"/>`;
        base += v;
      });
      // The last label is drawn too, unless it would sit on top of the one before it.
      const lastDrawn = Math.floor((buckets.length - 1) / labelEvery) * labelEvery;
      if (i % labelEvery === 0 || (i === buckets.length - 1 && (i - lastDrawn) * slot >= 40)) {
        svg += `<text class="axis" x="${cx}" y="${height - 8}" text-anchor="middle">${esc(b.label)}</text>`;
      }
      svg += `<rect class="hit" data-i="${i}" x="${pad.left + slot * i}" y="${pad.top}" width="${slot}" height="${plotH}"/>`;
    });
    svg += `<line class="baseline" x1="${pad.left}" x2="${width - pad.right}" y1="${y(0)}" y2="${y(0)}"/></svg>`;
    container.innerHTML = svg;

    container.querySelectorAll(".hit").forEach(hit => {
      const show = ev => {
        const b = buckets[Number(hit.dataset.i)];
        tooltip.innerHTML = b.tip;
        tooltip.hidden = false;
        const rect = hit.getBoundingClientRect();
        const tw = tooltip.offsetWidth;
        let left = rect.left + rect.width / 2 - tw / 2;
        left = Math.max(8, Math.min(window.innerWidth - tw - 8, left));
        tooltip.style.left = `${left}px`;
        tooltip.style.top = `${Math.max(8, rect.top - tooltip.offsetHeight - 6)}px`;
        hit.classList.add("is-hover");
      };
      const hide = () => { tooltip.hidden = true; hit.classList.remove("is-hover"); };
      hit.addEventListener("mouseenter", show);
      hit.addEventListener("mouseleave", hide);
      hit.addEventListener("click", show);
    });
  }

  function bucketTitle(b) {
    if (unit === "week") return `Week of ${fmtDate(b.start, false)}`;
    if (unit === "day") return fmtDate(b.start, false);
    return b.label;
  }

  function renderAuditChart() {
    const buckets = stats.series[unit];
    barChart($("auditChart"), buckets.map(b => ({
      label: b.label,
      values: { manual: b.manual, scheduled: b.scheduled },
      tip: `<b>${esc(bucketTitle(b))}</b><br>Manual: ${b.manual}<br>Scheduled: ${b.scheduled}<br>Failed: ${b.failed}<br>Emails sent: ${b.emailsSent}`
    })), [{ key: "manual", cls: "is-manual" }, { key: "scheduled", cls: "is-scheduled" }]);

    $("auditTable").innerHTML = `
      <table class="admin-table">
        <thead><tr><th>${unit === "week" ? "Week of" : "Period"}</th><th>Audits</th><th>Manual</th><th>Scheduled</th><th>Failed</th><th>Emails sent</th><th>Downloads</th></tr></thead>
        <tbody>${[...buckets].reverse().map(b => `<tr><td>${esc(bucketTitle(b))}</td><td>${b.audits}</td><td>${b.manual}</td><td>${b.scheduled}</td><td>${b.failed}</td><td>${b.emailsSent}</td><td>${b.downloads}</td></tr>`).join("")}</tbody>
      </table>`;
  }

  function renderDownloads() {
    const buckets = stats.series[unit];
    $("downloadsUnitNote").textContent = UNIT_LABELS[unit];
    barChart($("downloadChart"), buckets.map(b => ({
      label: b.label,
      values: { downloads: b.downloads },
      tip: `<b>${esc(bucketTitle(b))}</b><br>Downloads: ${b.downloads}${Object.entries(b.downloadsByFormat || {}).map(([f, n]) => `<br>${esc(FORMAT_LABELS[f] || f)}: ${n}`).join("")}`
    })), [{ key: "downloads", cls: "is-downloads" }], { height: 170 });

    const all = stats.periods[period];
    const entries = Object.entries(all.downloadsByFormat || {});
    $("downloadFormats").innerHTML = entries.length
      ? `<p class="muted">${esc(PERIOD_LABELS[period][0].toUpperCase() + PERIOD_LABELS[period].slice(1))}:</p><div class="fmt-chips">${entries.map(([f, n]) => `<span class="fmt-chip">${esc(FORMAT_LABELS[f] || f)} <b>${n}</b></span>`).join("")}</div>`
      : `<p class="muted">No downloads ${esc(PERIOD_LABELS[period])}.</p>`;
  }

  function renderSchedule() {
    const sc = stats.schedule;
    const c = sc.counts[period];
    const current = sc.current
      ? `<div class="admin-schedule-now is-on">
           <span class="admin-dot is-on"></span>
           <div><b>${esc(sc.current.summary)}</b><br>
           <span class="muted">${sc.current.recipients} recipient${sc.current.recipients === 1 ? "" : "s"} · ${esc(FORMAT_LABELS[sc.current.format] || sc.current.format)} · next run ${esc(fmtDate(sc.current.nextRunAt))}</span></div>
         </div>`
      : `<div class="admin-schedule-now is-off"><span class="admin-dot"></span><div><b>No schedule saved</b><br><span class="muted">Scheduled audits are off.</span></div></div>`;
    const missed = sc.missed.length
      ? `<p class="admin-subhead">Missed or failed scheduled times (latest 10)</p>
         <ul class="admin-missed">${sc.missed.map(m => `<li><span class="admin-badge ${m.status === "failed" ? "is-bad" : "is-warn"}">${m.status === "failed" ? "Failed" : "Missed"}</span>${esc(fmtDate(m.at))}</li>`).join("")}</ul>`
      : `<p class="muted admin-allran">Every scheduled time that was due has run.</p>`;
    $("scheduleBox").innerHTML = `
      ${current}
      <div class="admin-mini-stats">
        <div><span>Due</span><b>${c.due}</b></div>
        <div class="${c.ran ? "is-ok" : ""}"><span>Ran</span><b>${c.ran}</b></div>
        <div class="${c.failed ? "is-bad" : ""}"><span>Failed</span><b>${c.failed}</b></div>
        <div class="${c.missed ? "is-warn" : ""}"><span>Missed</span><b>${c.missed}</b></div>
      </div>
      ${missed}`;
  }

  function renderFindings() {
    const buckets = [...stats.series[unit]].reverse().filter(b => b.latest);
    $("findingsTable").innerHTML = buckets.length
      ? `<table class="admin-table">
           <thead><tr><th>${unit === "week" ? "Week of" : "Period"}</th><th>Last audit</th><th>Events</th><th>Expired</th><th>New cards</th><th>Ending soon</th><th>Broken links</th></tr></thead>
           <tbody>${buckets.map(b => {
             const l = b.latest;
             const cell = (v, cls) => `<td>${v == null ? "–" : v ? `<span class="num-pill ${cls}">${v}</span>` : `<span class="num-zero">0</span>`}</td>`;
             return `<tr><td>${esc(bucketTitle(b))}</td><td>${l.runId ? `#${l.runId} · ` : ""}${esc(fmtDate(l.at))}</td>${cell(l.total, "")}${cell(l.expired, "is-red")}${cell(l.newCards, "is-amber")}${cell(l.endingSoon, "is-plum")}${cell(l.linkIssues, "is-red")}</tr>`;
           }).join("")}</tbody>
         </table>`
      : `<p class="muted">No completed audits in the ${esc(UNIT_LABELS[unit])}.</p>`;
  }

  function describeActivity(item) {
    const d = item.data || {};
    const chip = (text, cls = "", icon = "") => ({ text, cls, icon });
    if (item.event === "audit") {
      const kind = d.kind === "scheduled" ? "Scheduled audit" : "Manual audit";
      const tag = d.kind === "scheduled" ? "Scheduled" : "Manual";
      if (d.status === "failed") {
        return { icon: "alert", tone: "is-bad", title: `${kind} failed`, tag, chips: d.durationMs ? [chip(fmtDuration(Math.round(d.durationMs / 1000)), "", "clock")] : [], note: d.error ? esc(d.error) : "" };
      }
      const chips = [chip(`${d.total ?? "?"} events`), chip(`${d.expired ?? 0} expired`, d.expired ? "c-red" : ""), chip(`${d.newCards ?? 0} new`, d.newCards ? "c-amber" : "")];
      if (d.linkIssues) chips.push(chip(`${d.linkIssues} broken link${d.linkIssues === 1 ? "" : "s"}`, "c-red"));
      if (d.emailStatus === "sent") chips.push(chip(`Email sent to ${d.emailsSent}`, "c-blue", "mail"));
      if (d.emailStatus === "failed") chips.push(chip("Email failed", "c-red", "mail"));
      if (d.durationMs) chips.push(chip(fmtDuration(Math.round(d.durationMs / 1000)), "", "clock"));
      return {
        icon: d.kind === "scheduled" ? "clock" : "play",
        tone: d.emailStatus === "failed" ? "is-bad" : "",
        title: `${kind}${d.runId ? ` #${d.runId}` : ""}${d.backfilled ? " (from history)" : ""}`,
        tag, chips, note: ""
      };
    }
    if (item.event === "download") {
      const chips = [chip(FORMAT_LABELS[d.format] || d.format || "Excel", "c-blue")];
      if (d.runId) chips.push(chip(`Audit #${d.runId}`));
      return { icon: "download", tone: "", title: "Report downloaded", tag: "Download", chips, note: "" };
    }
    if (item.event === "schedule") {
      if (d.action === "disabled") return { icon: "stop", tone: "", title: "Schedule disabled", tag: "Schedule", chips: [], note: "" };
      const day = d.frequency === "weekly" ? ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][Number(d.dayOfWeek)] : "";
      const when = d.frequency === "monthly" ? `Monthly, day ${d.dayOfMonth}` : d.frequency === "weekly" ? `Weekly, ${day}` : "Daily";
      return {
        icon: "pencil", tone: "", title: "Schedule saved", tag: "Schedule",
        chips: [chip(when, "c-gold"), chip(`${d.time} (${d.timezone})`, "", "clock"), chip(`${d.recipients} recipient${d.recipients === 1 ? "" : "s"}`), chip(FORMAT_LABELS[d.format] || d.format || "")],
        note: ""
      };
    }
    return { icon: "dot", tone: "", title: esc(item.event), tag: "", chips: [], note: "" };
  }

  let activityFilter = "all";

  function renderRecent() {
    const all = stats.recent;
    const matches = (item, filter) => {
      if (filter === "all") return true;
      if (filter === "failed") return describeActivity(item).tone === "is-bad";
      return item.event === filter;
    };
    const list = all.filter(item => matches(item, activityFilter));
    document.querySelectorAll("#activityPills button").forEach(b => {
      b.classList.toggle("is-active", b.dataset.filter === activityFilter);
      const count = b.querySelector("i");
      if (count) count.textContent = String(all.filter(item => matches(item, b.dataset.filter)).length);
    });

    if (!list.length) {
      $("recentList").innerHTML = `<li class="tl-empty">${all.length ? "Nothing matches this filter." : "No activity yet."}</li>`;
      return;
    }
    let html = "", lastDay = "";
    list.forEach(item => {
      const a = describeActivity(item);
      const key = dayKey(item.at);
      if (key !== lastDay) { lastDay = key; html += `<li class="tl-day"><span>${esc(dayLabel(item.at))}</span></li>`; }
      const chips = a.chips.filter(c => c.text).map(c => `<span class="tl-chip ${c.cls}">${c.icon ? ICON[c.icon] : ""}${esc(c.text)}</span>`).join("");
      html += `<li class="tl-item ${a.tone} act-${esc(item.event)}">
        <span class="tl-node" aria-hidden="true">${ICON[a.icon]}</span>
        <div class="tl-card">
          <div class="tl-row"><b>${a.title}</b>${a.tag ? `<span class="tl-tag">${esc(a.tag)}</span>` : ""}<time title="${esc(fmtDate(item.at))}">${esc(fmtClock(item.at))}</time></div>
          ${chips ? `<div class="tl-chips">${chips}</div>` : ""}
          ${a.note ? `<p class="tl-note">${a.note}</p>` : ""}
        </div></li>`;
    });
    $("recentList").innerHTML = html;
  }

  /* ---------- Controls ---------- */

  $("activityPills").addEventListener("click", event => {
    const button = event.target.closest("[data-filter]");
    if (!button || !stats) return;
    activityFilter = button.dataset.filter;
    renderRecent();
  });

  $("periodPills").addEventListener("click", event => {
    const button = event.target.closest("[data-period]");
    if (!button || !stats) return;
    period = button.dataset.period;
    syncPills();
    renderTiles();
    renderDownloads();
    renderSchedule();
  });

  $("unitPills").addEventListener("click", event => {
    const button = event.target.closest("[data-unit]");
    if (!button || !stats) return;
    unit = button.dataset.unit;
    syncPills();
    renderAuditChart();
    renderDownloads();
    renderFindings();
  });

  $("adminRefreshButton").addEventListener("click", async event => {
    const button = event.currentTarget;
    const label = button.querySelector(".lbl");
    button.disabled = true;
    button.classList.add("is-busy");
    label.textContent = "Refreshing…";
    try { await loadStats(); } finally {
      button.disabled = false;
      button.classList.remove("is-busy");
      label.textContent = "Refresh";
    }
  });

  $("adminPrintButton").addEventListener("click", () => {
    const tables = document.querySelectorAll(".admin-table-toggle");
    tables.forEach(t => { t.dataset.wasOpen = t.open ? "1" : ""; t.open = true; });
    window.print();
    tables.forEach(t => { t.open = t.dataset.wasOpen === "1"; });
  });

  let resizeTimer = null;
  window.addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => { if (stats && !content.hidden) { renderAuditChart(); renderDownloads(); } }, 150);
  });
  document.addEventListener("scroll", () => { tooltip.hidden = true; }, { passive: true });

  document.addEventListener("keydown", event => {
    if (event.key === "Escape") tooltip.hidden = true;
    const t = event.target;
    const typing = t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable);
    if (!typing && !event.ctrlKey && !event.metaKey && !event.altKey && event.key.toLowerCase() === "d" && window.ecmTheme) {
      window.ecmTheme.toggle();
    }
  });

  init().catch(error => showLocked(error.message));
})();
