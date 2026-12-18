/* =========================================================
   FESTIVE THEME (Christmas + New Year)
   - Turns itself on by date (visitor's local date):
       15 Dec - 30 Dec  -> Christmas (pine green + gold, light snow)
       31 Dec - 6 Jan   -> New Year  (midnight navy + gold, soft sparkles)
     This season only: after 6 Jan 2027 (FESTIVE_LAST_DAY) the normal look
     is back for good and the theme does not return next December. To use it
     again, move FESTIVE_LAST_DAY forward.
   - Only the header (dashboard) and the left panel (sign-in page) change.
     Colours that carry meaning (expired red, new-card amber, upcoming
     green) are not touched. Emails and Excel files are not affected.
   - Anyone can turn it off with the small button in the header; the
     browser remembers the choice for the season.
   - Preview any time with ?festive=christmas, ?festive=newyear or ?festive=off.
========================================================= */
(function () {
  "use strict";

  const STORAGE_KEY = "ecm-festive-off";
  const root = document.documentElement;

  // Last day of this season's theme (6 January 2027, end of day).
  const FESTIVE_LAST_DAY = new Date(2027, 0, 6, 23, 59, 59, 999);

  function seasonFor(date) {
    if (date > FESTIVE_LAST_DAY) return "";
    const month = date.getMonth(); // 0 = Jan, 11 = Dec
    const day = date.getDate();
    if (month === 11 && day >= 15 && day <= 30) return "christmas";
    if ((month === 11 && day === 31) || (month === 0 && day <= 6)) return "newyear";
    return "";
  }

  function previewSeason() {
    try {
      const value = new URLSearchParams(window.location.search).get("festive");
      return ["christmas", "newyear", "off"].includes(value) ? value : null;
    } catch {
      return null;
    }
  }

  function isTurnedOff() {
    try {
      return window.localStorage.getItem(STORAGE_KEY) === seasonKey();
    } catch {
      return false;
    }
  }

  // The "off" choice is remembered per season, so turning Christmas off
  // still lets the New Year theme (and next year's) appear.
  function seasonKey() {
    const now = new Date();
    const year = now.getMonth() === 0 ? now.getFullYear() - 1 : now.getFullYear();
    return `${season}-${year}`;
  }

  const preview = previewSeason();
  const season = preview === "off" ? "" : preview || seasonFor(new Date());
  if (!season) return;

  const reduceMotion = Boolean(
    window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );

  function newYearNumber() {
    const now = new Date();
    return now.getMonth() === 11 ? now.getFullYear() + 1 : now.getFullYear();
  }

  const LABELS = {
    christmas: "Season's Greetings",
    newyear: `Happy New Year ${newYearNumber()}`
  };

  const ICONS = {
    // Snowflake
    christmas:
      '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M12 2v20M4.5 6.5l15 11M19.5 6.5l-15 11"/><path d="M9.5 3.8 12 6l2.5-2.2M9.5 20.2 12 18l2.5 2.2"/></svg>',
    // Sparkle
    newyear:
      '<svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor" aria-hidden="true"><path d="M12 2l2.2 6.3L20.5 10l-6.3 2.2L12 18.5l-2.2-6.3L3.5 10l6.3-1.7z"/><circle cx="19" cy="18" r="1.6"/><circle cx="5" cy="19" r="1.1"/></svg>'
  };

  /* ---------- falling snow / twinkling sparkles ---------- */
  function startParticles(host) {
    if (!host || reduceMotion) return null;
    const canvas = document.createElement("canvas");
    canvas.className = "festive-canvas";
    canvas.setAttribute("aria-hidden", "true");
    host.prepend(canvas);

    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    let width = 0;
    let height = 0;
    let particles = [];
    let frame = 0;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    function makeParticle(randomY) {
      const snow = season === "christmas";
      return {
        x: Math.random() * width,
        y: randomY ? Math.random() * height : -6,
        r: snow ? 0.9 + Math.random() * 1.9 : 0.8 + Math.random() * 1.6,
        speed: snow ? 0.18 + Math.random() * 0.42 : 0,
        drift: Math.random() * Math.PI * 2,
        phase: Math.random() * Math.PI * 2,
        twinkle: 0.015 + Math.random() * 0.03
      };
    }

    function resize() {
      const rect = host.getBoundingClientRect();
      width = Math.max(1, rect.width);
      height = Math.max(1, rect.height);
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const count = Math.round(Math.min(46, Math.max(14, width / 26)));
      particles = Array.from({ length: count }, () => makeParticle(true));
    }

    function draw() {
      ctx.clearRect(0, 0, width, height);
      for (const p of particles) {
        if (season === "christmas") {
          p.drift += 0.012;
          p.y += p.speed;
          p.x += Math.sin(p.drift) * 0.25;
          if (p.y > height + 4) Object.assign(p, makeParticle(false));
          ctx.globalAlpha = 0.55 + Math.sin(p.phase) * 0.2;
          ctx.fillStyle = "#FFFFFF";
        } else {
          p.phase += p.twinkle;
          ctx.globalAlpha = Math.max(0, Math.sin(p.phase)) * 0.85;
          ctx.fillStyle = "#F1D58A";
        }
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.globalAlpha = 1;
      frame = requestAnimationFrame(draw);
    }

    resize();
    if (typeof ResizeObserver === "function") {
      new ResizeObserver(resize).observe(host);
    } else {
      window.addEventListener("resize", resize);
    }
    document.addEventListener("visibilitychange", () => {
      cancelAnimationFrame(frame);
      if (!document.hidden && root.dataset.festive) frame = requestAnimationFrame(draw);
    });
    frame = requestAnimationFrame(draw);

    return {
      stop() {
        cancelAnimationFrame(frame);
        canvas.remove();
      }
    };
  }

  /* ---------- header chip + on/off button ---------- */
  let particles = null;

  function particleHost() {
    return document.querySelector(".topbar") || document.querySelector(".showcase");
  }

  function apply(on) {
    if (on) {
      root.dataset.festive = season;
      if (!particles) particles = startParticles(particleHost());
    } else {
      delete root.dataset.festive;
      if (particles) particles.stop();
      particles = null;
    }
    renderControls(on);
  }

  function renderControls(on) {
    const topbarActions = document.querySelector(".topbar .header-actions");
    const showcaseTop = document.querySelector(".showcase-top");
    const container = topbarActions || showcaseTop;
    if (!container) return;

    let chip = container.querySelector(".festive-chip");
    if (!chip) {
      chip = document.createElement("span");
      chip.className = "festive-chip";
      if (topbarActions) container.prepend(chip);
      else container.append(chip);
    }

    if (on) {
      chip.classList.remove("is-off");
      chip.innerHTML = `
        <span class="festive-chip-icon">${ICONS[season]}</span>
        <span class="festive-chip-text">${LABELS[season]}</span>
        <button type="button" class="festive-toggle" aria-label="Turn the festive theme off" title="Turn the festive theme off">&times;</button>`;
    } else {
      chip.classList.add("is-off");
      chip.innerHTML = `
        <button type="button" class="festive-toggle" aria-label="Turn the festive theme on" title="Turn the festive theme on">${ICONS[season]}</button>`;
    }

    chip.querySelector(".festive-toggle").addEventListener("click", () => {
      try {
        if (on) window.localStorage.setItem(STORAGE_KEY, seasonKey());
        else window.localStorage.removeItem(STORAGE_KEY);
      } catch {
        /* storage blocked: the choice lasts until the page reloads */
      }
      apply(!on);
    });
  }

  function init() {
    // A preview link always shows the theme, even if it was turned off.
    apply(preview ? true : !isTurnedOff());
  }

  // Colours apply before the first paint, so the header does not flash green.
  if (preview || !isTurnedOff()) root.dataset.festive = season;

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
