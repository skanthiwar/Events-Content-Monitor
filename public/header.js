/* Shared header behaviour (audit workspace + admin):
   - account menu (opens under the avatar; closes on outside click, Esc, scroll-away)
   - compact header once the page is scrolled
   - sign-out for pages that have no sign-out logic of their own
   Purely visual: it never touches audits, schedules, e-mail or statistics. */
(function () {
  "use strict";

  const topbar = document.querySelector(".topbar");
  const button = document.getElementById("accountButton");
  const menu = document.getElementById("accountMenu");
  if (!topbar) return;

  let open = false; // is the account menu open

  /* ---------- Compact on scroll (with a gap so it never flickers) ---------- */
  let compact = false;
  let ticking = false;

  function updateCompact() {
    ticking = false;
    const y = window.scrollY || document.documentElement.scrollTop || 0;
    if (!compact && y > 48) {
      compact = true;
      topbar.classList.add("is-compact");
    } else if (compact && y < 12) {
      compact = false;
      topbar.classList.remove("is-compact");
    }
  }

  window.addEventListener("scroll", () => {
    if (!ticking) {
      ticking = true;
      window.requestAnimationFrame(updateCompact);
    }
    if (open) place();
  }, { passive: true });
  updateCompact();

  if (!button || !menu) return;

  /* ---------- Account menu ---------- */
  // The menu lives on <body>: the festive theme clips the header's contents.
  document.body.appendChild(menu);

  const items = () =>
    Array.from(menu.querySelectorAll(".account-item")).filter(el => !el.hidden && el.offsetParent !== null);

  function place() {
    const rect = button.getBoundingClientRect();
    menu.style.top = `${Math.round(rect.bottom + 10)}px`;
    menu.style.right = `${Math.max(12, Math.round(window.innerWidth - rect.right))}px`;
  }

  function openMenu() {
    menu.hidden = false;
    open = true;
    place();
    button.setAttribute("aria-expanded", "true");
  }

  function closeMenu(returnFocus) {
    if (!open) return;
    menu.hidden = true;
    open = false;
    button.setAttribute("aria-expanded", "false");
    if (returnFocus) button.focus();
  }

  button.addEventListener("click", event => {
    event.stopPropagation();
    if (open) closeMenu(false);
    else openMenu();
  });

  document.addEventListener("click", event => {
    if (open && !menu.contains(event.target) && !button.contains(event.target)) closeMenu(false);
  });

  document.addEventListener("keydown", event => {
    if (!open) return;
    if (event.key === "Escape") {
      event.preventDefault();
      closeMenu(true);
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const list = items();
      if (!list.length) return;
      const index = list.indexOf(document.activeElement);
      const next = event.key === "ArrowDown"
        ? list[(index + 1) % list.length]
        : list[(index - 1 + list.length) % list.length];
      next.focus();
    } else if (event.key === "Tab" && !menu.contains(document.activeElement) && document.activeElement !== button) {
      closeMenu(false);
    }
  });

  window.addEventListener("resize", () => closeMenu(false));
  menu.addEventListener("click", event => {
    if (event.target.closest("a.account-item")) closeMenu(false);
  });

  /* ---------- Who is signed in ---------- */
  const avatar = document.getElementById("accountAvatar");
  const avatarBig = document.getElementById("accountAvatarBig");
  const nameEl = document.getElementById("accountName");
  const head = document.getElementById("accountHead");
  const MENU_ICON =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16"/></svg>';

  fetch("/api/session", { cache: "no-store" })
    .then(response => response.json())
    .then(session => {
      const signOutItems = menu.querySelectorAll("[data-signout]");
      if (session.authEnabled && session.userId) {
        const letter = String(session.userId).trim().charAt(0) || "?";
        if (avatar) avatar.textContent = letter;
        if (avatarBig) avatarBig.textContent = letter;
        if (nameEl) nameEl.textContent = session.userId;
        signOutItems.forEach(el => { el.hidden = false; });
      } else {
        // Sign-in is off: no account to show, only the page links on small screens.
        topbar.classList.add("no-auth");
        if (avatar) avatar.innerHTML = MENU_ICON;
        if (head) head.hidden = true;
        signOutItems.forEach(el => { el.hidden = true; });
      }
    })
    .catch(() => {
      if (avatar && !avatar.textContent.trim()) avatar.textContent = "•";
    });

  /* ---------- Sign out (pages whose own script does not handle it) ---------- */
  menu.querySelectorAll("[data-signout]").forEach(el => {
    el.addEventListener("click", async () => {
      el.disabled = true;
      try {
        await fetch("/api/logout", { method: "POST", cache: "no-store" });
      } catch {
        /* leave anyway: the sign-in page shows the right state */
      }
      window.location.replace("/login");
    });
  });
})();
