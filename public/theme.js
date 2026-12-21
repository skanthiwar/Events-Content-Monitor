/* Light / dark mode.
   First visit follows the device setting. Clicking the header button (or
   pressing D) saves the choice in this browser, and from then on it wins.
   Runs in <head>, so the right colours are set before the first paint. */
(function () {
  "use strict";

  const STORAGE_KEY = "ecm-theme";
  const root = document.documentElement;
  const media = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;

  function savedTheme() {
    try {
      const value = window.localStorage.getItem(STORAGE_KEY);
      return value === "dark" || value === "light" ? value : null;
    } catch {
      return null;
    }
  }

  function deviceTheme() {
    return media && media.matches ? "dark" : "light";
  }

  function current() {
    return root.getAttribute("data-theme") === "dark" ? "dark" : "light";
  }

  function apply(theme) {
    root.setAttribute("data-theme", theme);
    // Light mode stays exactly as before: only dark mode sets a colour scheme.
    if (theme === "dark") root.style.colorScheme = "dark";
    else root.style.removeProperty("color-scheme");
    syncButton();
  }

  function set(theme) {
    try {
      window.localStorage.setItem(STORAGE_KEY, theme);
    } catch {
      /* storage blocked: the choice lasts until the page reloads */
    }
    apply(theme);
  }

  function toggle() {
    set(current() === "dark" ? "light" : "dark");
    return current();
  }

  const ICONS = {
    // Shown icon = what a click switches to.
    dark: '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>',
    light: '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><circle cx="12" cy="12" r="4.2" fill="currentColor"/><g stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 2.5v2.2M12 19.3v2.2M2.5 12h2.2M19.3 12h2.2M5.3 5.3l1.6 1.6M17.1 17.1l1.6 1.6M5.3 18.7l1.6-1.6M17.1 6.9l1.6-1.6"/></g></svg>'
  };

  function syncButton() {
    const button = document.getElementById("themeToggle");
    if (!button) return;
    const dark = current() === "dark";
    const label = dark ? "Switch to light mode (D)" : "Switch to dark mode (D)";
    button.innerHTML = dark ? ICONS.light : ICONS.dark;
    button.setAttribute("aria-label", label);
    button.setAttribute("title", label);
    button.setAttribute("aria-pressed", String(dark));
  }

  function addButton() {
    const actions = document.querySelector(".topbar .header-actions");
    if (!actions || document.getElementById("themeToggle")) return;
    const button = document.createElement("button");
    button.type = "button";
    button.id = "themeToggle";
    button.className = "theme-toggle";
    button.addEventListener("click", toggle);
    const signOut = document.getElementById("signOutButton");
    actions.insertBefore(button, actions.querySelector(".account") || (signOut && signOut.parentNode === actions ? signOut : null));
    syncButton();
  }

  apply(savedTheme() || deviceTheme());

  // Follow the device while no choice has been saved.
  if (media) {
    const follow = () => {
      if (!savedTheme()) apply(deviceTheme());
    };
    if (media.addEventListener) media.addEventListener("change", follow);
    else if (media.addListener) media.addListener(follow);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", addButton);
  } else {
    addButton();
  }

  window.ecmTheme = { toggle, set, current };
})();
