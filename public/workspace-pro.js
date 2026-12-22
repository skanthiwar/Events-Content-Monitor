/* Audit workspace: live status card in the hero (display only).
   Reads the same two GET endpoints the page already uses
   (/api/history and /api/schedule). It never changes data and
   never touches the audit, export, scheduler or email code.
   If anything fails, the decorative hero stays as it was. */
(function () {
  "use strict";

  const intro = document.querySelector(".intro");
  const content = intro && intro.querySelector(".intro-content");
  if (!intro || !content) return;

  const esc = value => String(value ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));

  function ago(iso) {
    const sec = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
    if (sec < 60) return "just now";
    if (sec < 3600) return `${Math.floor(sec / 60)} min ago`;
    if (sec < 86400) return `${Math.floor(sec / 3600)} h ago`;
    const d = Math.floor(sec / 86400);
    return `${d} day${d === 1 ? "" : "s"} ago`;
  }

  function shortDate(iso) {
    try {
      return new Date(iso).toLocaleString(undefined, { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
    } catch { return ""; }
  }

  // Count a number up from 0 (display only; always ends on the exact value).
  function countUp(el, target) {
    if (!Number.isFinite(target) || target === 0 || (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches)) {
      el.textContent = String(target);
      return;
    }
    const start = performance.now(), dur = 900;
    const step = now => {
      const t = Math.min(1, (now - start) / dur);
      el.textContent = String(Math.round(target * (1 - Math.pow(1 - t, 3))));
      if (t < 1) requestAnimationFrame(step); else el.textContent = String(target);
    };
    requestAnimationFrame(step);
  }

  async function getJson(url) {
    const response = await fetch(url, { cache: "no-store" });
    if (!response.ok) throw new Error(String(response.status));
    return response.json();
  }

  async function build() {
    const [history, schedule] = await Promise.all([
      getJson("/api/history").catch(() => null),
      getJson("/api/schedule").catch(() => null)
    ]);

    intro.querySelectorAll(".intro-live, .intro-live-chips").forEach(el => el.remove());
    intro.classList.remove("has-live");

    const run = history && history.available && Array.isArray(history.runs) ? history.runs[0] : null;
    const chips = [];

    if (run) {
      const expired = Number(run.expired) || 0;
      const broken = Number(run.linkIssues) || 0;
      let tone = "is-good", text = "All clear in the latest audit";
      if (expired || broken) {
        tone = "is-warn";
        text = [expired ? `${expired} expired` : "", broken ? `${broken} broken link${broken === 1 ? "" : "s"}` : ""].filter(Boolean).join(" · ") + " in the latest audit";
      }
      chips.push(`<span class="live-chip ${tone}"><i></i>${esc(text)}</span>`);
    }

    if (schedule) {
      chips.push(schedule.enabled && schedule.nextRunAt
        ? `<span class="live-chip"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/></svg>Next scheduled audit ${esc(shortDate(schedule.nextRunAt))}</span>`
        : `<span class="live-chip is-muted"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/></svg>No schedule saved</span>`);
    }

    if (chips.length) {
      const row = document.createElement("div");
      row.className = "intro-live-chips";
      row.innerHTML = chips.join("");
      content.appendChild(row);
    }

    if (run) {
      const total = Math.max(1, Number(run.total) || 0);
      const row = (label, value, tone, delay) => {
        const n = Number(value) || 0;
        const pct = n ? Math.max(8, Math.min(100, Math.round((n / total) * 100))) : 0;
        return `<div class="live-row" style="--d:${delay}ms">
          <span class="live-row-label">${esc(label)}</span>
          <span class="live-row-bar"><i style="--w:${pct}%"></i></span>
          <b class="live-pill ${n ? tone : "is-ok"}" data-count="${n}">${n}</b>
        </div>`;
      };
      const card = document.createElement("aside");
      card.className = "intro-live intro-scan";
      card.setAttribute("aria-label", "Latest audit");
      card.innerHTML = `
        <div class="live-head"><span class="live-head-title">Latest audit</span><span class="intro-scan-live">Live</span></div>
        <div class="intro-live-main"><strong>#${esc(run.id)}</strong><span><em data-count="${Number(run.total) || 0}">${esc(run.total)}</em> events</span></div>
        ${row("Expired", run.expired, "is-warn", 250)}
        ${row("Ending soon", run.endingSoon ?? 0, "is-new", 450)}
        ${row("Broken links", run.linkIssues ?? 0, "is-warn", 650)}
        <span class="intro-live-meta">${esc(ago(run.scannedAt || run.createdAt))} · ${run.kind === "scheduled" ? "Scheduled" : "Manual"}</span>
        <span class="intro-scan-beam" aria-hidden="true"></span>`;
      intro.appendChild(card);
      intro.classList.add("has-live");
      card.querySelectorAll("[data-count]").forEach(el => countUp(el, Number(el.dataset.count)));
    }
  }

  build().catch(() => {});

  // The page re-renders the history list after every audit; refresh the card then.
  const list = document.getElementById("historyList");
  if (list && window.MutationObserver) {
    let timer = null;
    new MutationObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(() => build().catch(() => {}), 700);
    }).observe(list, { childList: true });
  }
})();
