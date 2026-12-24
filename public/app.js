/* Sign-in: if the server says the session has ended, go to the sign-in page. */

const nativeFetch = window.fetch.bind(window);
let redirectingToLogin = false;

function redirectToLogin() {
  if (redirectingToLogin) return;
  redirectingToLogin = true;
  const next = window.location.pathname + window.location.search;
  window.location.replace(next === "/" ? "/login" : `/login?next=${encodeURIComponent(next)}`);
}

window.fetch = async (...args) => {
  const response = await nativeFetch(...args);
  if (response.status === 401) {
    const target = String(args[0]?.url || args[0] || "");
    if (target.startsWith("/api/") && !target.startsWith("/api/login")) {
      redirectToLogin();
    }
  }
  return response;
};

const pageUrlInput = document.getElementById("pageUrl");
const scanButton = document.getElementById("scanButton");
const scanMessage = document.getElementById("scanMessage");
const resultsSection = document.getElementById("resultsSection");
const eventList = document.getElementById("eventList");
const statusFilter = document.getElementById("statusFilter");
const exportButton = document.getElementById("exportButton");
const exportFormat = document.getElementById("exportFormat");

const scheduleEmail = document.getElementById("scheduleEmail");
const emailChipBox = document.getElementById("emailChipBox");
const emailChipsContainer = document.getElementById("emailChips");
const scheduleFrequency = document.getElementById("scheduleFrequency");
const scheduleDayOfWeek = document.getElementById("scheduleDayOfWeek");
const scheduleDayOfMonth = document.getElementById("scheduleDayOfMonth");
const scheduleDayOfWeekField = document.getElementById("scheduleDayOfWeekField");
const scheduleDayOfMonthField = document.getElementById("scheduleDayOfMonthField");
const scheduleTime = document.getElementById("scheduleTime");
const scheduleTimezone = document.getElementById("scheduleTimezone");
const scheduleFormat = document.getElementById("scheduleFormat");
const saveScheduleButton = document.getElementById("saveScheduleButton");
const disableScheduleButton = document.getElementById("disableScheduleButton");
const scheduleMessage = document.getElementById("scheduleMessage");
const scheduleStatus = document.getElementById("scheduleStatus");

const INITIAL_SCAN_BUTTON_HTML = scanButton ? scanButton.innerHTML : "Run Event Audit";
const EMAIL_SYNTAX_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const WEEKDAY_NAMES = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday"
];

let latestResults = [];
let recipientChips = [];
let scheduleIsActive = false;
let scheduledScanRunning = false;
let lastRenderedRunKey = "";
let scanStageTimer = null;
let resultsSearchQuery = "";
let activeChangeTag = null;
let linkIssuesOnly = false; // opened from the "Link Issues" stat card
let currentAuditData = null;
let auditHistoryRuns = [];
let lastSeenScheduledRunKey = "";
let historyShowAll = false;
let lastHistoryData = null;
const HISTORY_INITIAL_COUNT = 2;

/* General helpers */

/**
 * Reads a JSON API response. If the server (e.g. Vercel on a timeout or
 * crash) returns a non-JSON error page, turn it into a readable error
 * instead of "Unexpected token ... is not valid JSON".
 */
async function readJsonResponse(response) {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    if (response.status === 504 || /FUNCTION_INVOCATION_TIMEOUT/i.test(text)) {
      return { error: "The server took too long to finish the scan (time limit reached). Please try again." };
    }
    return {
      error: `The server returned an unexpected response (HTTP ${response.status}). ${text.replace(/\s+/g, " ").trim().slice(0, 160)}`
    };
  }
}

function cleanDisplay(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function escapeHtml(value = "") {
  return String(value).replace(/[&<>"']/g, char => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#039;"
  }[char]));
}

function normalizeReportFormatValue(rawFormat, fallback = "xlsx-tabs") {
  const value = String(rawFormat || "").trim().toLowerCase();
  if (value === "xlsx-tabs" || value === "xlsx-single" || value === "csv") {
    return value;
  }
  if (value === "xlsx") {
    return "xlsx-tabs";
  }
  return fallback;
}

function shorten(value, max = 165) {
  const text = cleanDisplay(value) || "No description available";

  return text.length > max
    ? `${text.slice(0, max).trim()}…`
    : text;
}

function formatDate(value) {
  if (!value) return "Not available";

  const date = new Date(value);

  return Number.isNaN(date.getTime())
    ? String(value)
    : date.toLocaleString();
}

function formatTime12Hour(time24) {
  const match = String(time24 || "").match(/^([01]\d|2[0-3]):([0-5]\d)$/);
  if (!match) return time24 || "";

  let hour = Number(match[1]);
  const minute = match[2];
  const period = hour >= 12 ? "PM" : "AM";
  hour = hour % 12 || 12;

  return `${hour}:${minute} ${period}`;
}

function getOrdinalSuffix(day) {
  const num = Number(day);
  if (num >= 11 && num <= 13) return "th";
  switch (num % 10) {
    case 1: return "st";
    case 2: return "nd";
    case 3: return "rd";
    default: return "th";
  }
}

/** " Next audit: Wed, 23 Dec, 7:37 PM (starts within about a minute)." */
function formatNextRun(nextRunIso, timeZone) {
  if (!nextRunIso) return "";
  try {
    const label = new Date(nextRunIso).toLocaleString("en-IN", {
      timeZone: timeZone || "Asia/Kolkata",
      weekday: "short",
      day: "numeric",
      month: "short",
      hour: "numeric",
      minute: "2-digit"
    });
    return ` Next audit: ${label} (starts within about a minute of this time).`;
  } catch {
    return "";
  }
}

function formatScheduleSummary(schedule) {
  if (!schedule) return "";

  const timeFormatted = formatTime12Hour(schedule.time);
  const tz = schedule.timezone || "Asia/Kolkata";
  const freq = schedule.frequency || "daily";

  if (freq === "weekly") {
    const dayName = WEEKDAY_NAMES[Number(schedule.dayOfWeek)] || "Monday";
    return `Audit is scheduled every ${dayName} at ${timeFormatted} (${tz}).`;
  }

  if (freq === "monthly") {
    const dayNum = Math.min(28, Math.max(1, Number(schedule.dayOfMonth || 1)));
    return `Audit is scheduled on the ${dayNum}${getOrdinalSuffix(dayNum)} of every month at ${timeFormatted} (${tz}).`;
  }

  return `Audit is scheduled daily at ${timeFormatted} (${tz}).`;
}

// Top-of-page cards (under the "Upcoming Events" title) are shown as
// "Featured Events"; older audits saved them blank or as "Upcoming Events".
const FEATURED_LOCATION = "Featured Events";

function normalizeDisplayLocation(location) {
  const value = cleanDisplay(location);
  return !value || /^(upcoming|featured) events$/i.test(value) ? FEATURED_LOCATION : value;
}

function getActualPageLocation(event) {
  const explicit = cleanDisplay(event.pageLocation || event.location);
  if (explicit) return normalizeDisplayLocation(explicit);

  const parts = [
    cleanDisplay(event.tab),
    cleanDisplay(event.accordion)
  ].filter(Boolean);

  return normalizeDisplayLocation([...new Set(parts)].join(" / "));
}

function getChangeTags(event) {
  return Array.isArray(event?.changeTags) ? event.changeTags : [];
}

function isNewCard(event) {
  return getChangeTags(event).includes("new");
}

function hasLinkIssue(event) {
  return event?.registrationLinkValid === false;
}

/* Plain-language reason a registration link failed (from the audit finding) */

const HTTP_STATUS_REASONS = {
  400: "The website rejected the request (400 Bad Request).",
  401: "The page requires a login (401).",
  403: "The website refused access to the page (403 Forbidden).",
  404: "Page not found (404). The page no longer exists or the address is wrong.",
  405: "The website does not allow this page to be opened (405).",
  408: "The website took too long to respond (408).",
  410: "The page has been removed permanently (410).",
  429: "The website refused because of too many requests (429).",
  500: "The website had an internal error (500).",
  502: "The website's server is not responding properly (502 Bad Gateway).",
  503: "The website is temporarily unavailable (503).",
  504: "The website's server timed out (504)."
};

function getLinkFinding(event) {
  const findings = Array.isArray(event?.findings) ? event.findings : [];
  return findings.find(item =>
    typeof item === "string" && /registration link/i.test(item)
  ) || "";
}

function describeLinkIssue(event) {
  const finding = getLinkFinding(event);

  if (/^Missing registration link/i.test(finding) || !cleanDisplay(event?.registrationUrl)) {
    return "This event card has no registration link.";
  }
  if (/^Malformed registration link/i.test(finding)) {
    return "The link is not a valid web address.";
  }
  const protocol = finding.match(/Unsupported registration link protocol \(([^)]+)\)/i);
  if (protocol) {
    return `The link is not a web page link (${protocol[1]} link).`;
  }
  if (/redirects in a loop/i.test(finding)) {
    return "The link keeps redirecting and never opens a page.";
  }
  const http = finding.match(/returned HTTP (\d{3})/i);
  if (http) {
    const code = Number(http[1]);
    return HTTP_STATUS_REASONS[code] ||
      (code >= 500
        ? `The website had a server error (${code}).`
        : `The website returned an error (${code}).`);
  }
  const unreachable = finding.match(/unreachable \(([^)]+)\)/i);
  if (unreachable) {
    const reason = unreachable[1];
    if (/timed out/i.test(reason)) return "The website did not respond in time (it may be down or very slow).";
    if (/ENOTFOUND|EAI_AGAIN/i.test(reason)) return "The website address does not exist (domain not found).";
    if (/ECONNREFUSED|ECONNRESET|EPIPE/i.test(reason)) return "The website refused the connection.";
    if (/CERT|SSL|TLS|self.signed/i.test(reason)) return "The website's security certificate is invalid or expired.";
    return `The website could not be reached (${reason}).`;
  }
  return finding || "The registration link could not be opened.";
}

function getStatusLabel(status) {
  return status === "expired" ? "Expired" : "Upcoming";
}

function getSafeUrl(value) {
  if (!value) return "";

  try {
    const url = new URL(String(value).trim(), window.location.origin);

    if (!["http:", "https:"].includes(url.protocol)) {
      return "";
    }

    return url.href;
  } catch {
    return "";
  }
}

function getEventScreenshotUrl(event) {
  if (!event || event.screenshotAvailable === false) {
    return "";
  }

  return getSafeUrl(event.screenshotUrl);
}

function getAuditFindings(event) {
  const findings = [];

  if (Array.isArray(event.findings)) {
    event.findings.forEach(item => {
      if (typeof item === "string" && item.trim()) {
        findings.push(item.trim());
      } else if (item && typeof item === "object") {
        const message = item.message || item.description || item.reason;
        if (message) findings.push(String(message));
      }
    });
  }

  if (event.statusReason && !findings.includes(event.statusReason)) {
    findings.push(event.statusReason);
  }

  if (event.screenshotError) {
    findings.push(`Screenshot capture issue: ${event.screenshotError}`);
  }

  return [...new Set(findings)];
}

function parseRecipientEmails(rawValue) {
  const sourceText = Array.isArray(rawValue) ? rawValue.join(",") : String(rawValue || "");
  const tokens = sourceText
    .split(/[\s,;]+/)
    .map(token => token.trim())
    .filter(Boolean);

  const valid = [];
  const invalid = [];
  const seen = new Set();

  for (const token of tokens) {
    const normalized = token.toLowerCase();
    if (!EMAIL_SYNTAX_REGEX.test(normalized)) {
      invalid.push(token);
      continue;
    }

    if (!seen.has(normalized)) {
      seen.add(normalized);
      valid.push(normalized);
    }
  }

  return { valid, invalid };
}

const SCHEDULE_LOCK_BUTTON_HTML =
  '<span aria-hidden="true">🔒</span> Scheduled audit running…';

// True while THIS browser tab is running a manual audit. The periodic
// schedule poll must not re-enable the button in the middle of it.
let manualScanInProgress = false;

function syncManualScanLock() {
  const locked = Boolean(scheduledScanRunning);

  if (scanButton && !manualScanInProgress) {
    scanButton.disabled = locked;
    scanButton.setAttribute("aria-disabled", String(locked));
    scanButton.classList.toggle("is-schedule-locked", locked);
    scanButton.innerHTML = locked ? SCHEDULE_LOCK_BUTTON_HTML : INITIAL_SCAN_BUTTON_HTML;
    scanButton.title = locked
      ? "A scheduled audit is running. Manual audits unlock when it finishes."
      : "";
  }

  if (pageUrlInput && !manualScanInProgress) {
    pageUrlInput.disabled = locked;
  }

  if (scanMessage) {
    if (locked) {
      scanMessage.className = "scan-message";
      scanMessage.textContent = queuedManualScan
        ? QUEUED_SCAN_MESSAGE
        : "Scheduled audit is running. Manual scanning is temporarily locked until it finishes.";
    } else if (
      scanMessage.textContent ===
        "Scheduled audit is running. Manual scanning is temporarily locked until it finishes." ||
      scanMessage.textContent === QUEUED_SCAN_MESSAGE
    ) {
      scanMessage.textContent = "";
      scanMessage.className = "scan-message";
    }
  }
}

/* Active scanning UI & counter animation helpers */

function setScanningUiState(isScanning) {
  const scanPanel = document.querySelector(".scan-panel");
  if (!scanPanel) return;

  scanPanel.classList.toggle("is-scanning", Boolean(isScanning));
  scanPanel.querySelectorAll(".scan-live-status").forEach(el => el.remove());

  if (scanStageTimer) {
    clearTimeout(scanStageTimer);
    scanStageTimer = null;
  }

  if (!isScanning) return;

  const statusBox = document.createElement("div");
  statusBox.className = "scan-live-status";
  statusBox.setAttribute("role", "status");
  statusBox.setAttribute("aria-live", "polite");
  statusBox.innerHTML = `
    <span class="scan-live-spinner" aria-hidden="true"></span>
    <div class="scan-live-text">
      <span class="scan-live-title">Auditing Events Page…</span>
      <ol class="scan-steps">
        ${SCAN_STEPS.map((step, i) => `
          <li class="scan-step" data-step="${i}">
            <span class="scan-step-mark" aria-hidden="true"></span>
            <span class="scan-step-label">${step.label}</span>
          </li>
        `).join("")}
      </ol>
    </div>
  `;

  if (scanMessage) {
    scanMessage.before(statusBox);
  } else {
    scanPanel.appendChild(statusBox);
  }

  setScanStep(statusBox, 0);
}

// The server does not report progress while it scans, so the steps move
// on after typical times. The last step stays active until the audit ends.
const SCAN_STEPS = [
  { label: "Opening page", after: 0 },
  { label: "Reading cards", after: 8000 },
  { label: "Checking links", after: 22000 },
  { label: "Comparing", after: 45000 }
];

function setScanStep(statusBox, index) {
  if (!statusBox.isConnected) return;
  statusBox.querySelectorAll(".scan-step").forEach((el, i) => {
    el.classList.toggle("is-done", i < index);
    el.classList.toggle("is-active", i === index);
    if (i === index) el.setAttribute("aria-current", "step");
    else el.removeAttribute("aria-current");
  });
  const next = SCAN_STEPS[index + 1];
  if (next) {
    scanStageTimer = setTimeout(
      () => setScanStep(statusBox, index + 1),
      next.after - SCAN_STEPS[index].after
    );
  }
}

// Counts a number up from 0. If the number is not on screen yet (for
// example while the page is still scrolling to the results), it waits
// until it comes into view, so the count is actually seen.
const counterRuns = new WeakMap();

function animateCounterValue(el, targetValue, duration = 900) {
  if (!el) return;
  const target = Number(targetValue) || 0;
  const run = {};
  const previous = counterRuns.get(el);
  if (previous?.observer) previous.observer.disconnect();
  counterRuns.set(el, run);

  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches || target === 0) {
    el.textContent = String(target);
    return;
  }

  el.textContent = "0";

  const count = () => {
    const start = performance.now();
    const tick = now => {
      if (counterRuns.get(el) !== run) return; // a newer count took over
      const progress = Math.min((now - start) / duration, 1);
      const eased = 1 - Math.pow(1 - progress, 3);
      el.textContent = String(Math.round(eased * target));
      if (progress < 1) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  };

  if (typeof IntersectionObserver !== "function") {
    count();
    return;
  }
  run.observer = new IntersectionObserver(entries => {
    if (!entries.some(entry => entry.isIntersecting)) return;
    run.observer.disconnect();
    run.observer = null;
    if (counterRuns.get(el) === run) count();
  }, { threshold: 0.6 });
  run.observer.observe(el);
}

/* ---------- Pop-up messages (bottom centre) ---------- */

const TOAST_LIMIT = 3;
const TOAST_MS = 5000;

// Messages sit just under the green header (top-right; full width on
// phones). The header is sticky on most screens, so follow its bottom edge.
function positionToastStack() {
  const stack = document.getElementById("toastStack");
  if (!stack || !stack.childElementCount) return;
  const header = document.querySelector(".topbar");
  const bottom = header ? header.getBoundingClientRect().bottom : 0;
  stack.style.top = `${Math.max(12, Math.round(bottom) + 12)}px`;
}

window.addEventListener("scroll", positionToastStack, { passive: true });
window.addEventListener("resize", positionToastStack);

function getToastStack() {
  let stack = document.getElementById("toastStack");
  if (!stack) {
    stack = document.createElement("div");
    stack.id = "toastStack";
    stack.className = "toast-stack";
    document.body.appendChild(stack);
  }
  return stack;
}

function showToast(message, { type = "success", sticky = false } = {}) {
  if (!message) return;
  const stack = getToastStack();
  const toast = document.createElement("div");
  toast.className = `toast is-${type}`;
  toast.setAttribute("role", type === "error" ? "alert" : "status");
  toast.setAttribute("aria-live", type === "error" ? "assertive" : "polite");
  const icon = type === "error" ? "!" : type === "info" ? "i" : "✓";
  toast.innerHTML = `
    <span class="toast-icon" aria-hidden="true">${icon}</span>
    <span class="toast-text">${escapeHtml(message)}</span>
    <button type="button" class="toast-close" aria-label="Close message">&times;</button>`;

  let timer = null;
  const close = () => {
    clearTimeout(timer);
    if (toast.classList.contains("is-leaving")) return;
    toast.classList.add("is-leaving");
    const done = () => toast.remove();
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) done();
    else setTimeout(done, 220);
  };
  const startTimer = () => {
    if (!sticky) timer = setTimeout(close, TOAST_MS);
  };
  toast.querySelector(".toast-close").addEventListener("click", close);
  toast.addEventListener("mouseenter", () => clearTimeout(timer));
  toast.addEventListener("mouseleave", startTimer);
  toast.addEventListener("focusin", () => clearTimeout(timer));

  stack.appendChild(toast);
  positionToastStack();
  const shown = [...stack.querySelectorAll(".toast:not(.is-leaving)")];
  shown.slice(0, Math.max(0, shown.length - TOAST_LIMIT)).forEach(old => old.remove());
  startTimer();
  return { close };
}

/* Signature Creative Tool & Results Design System */

function ensureResultsToolbarExtras() {
  const filterRow = document.querySelector(".filter-row");
  if (!filterRow || !statusFilter) return;

  if (document.getElementById("resultsToolbarControls")) {
    return;
  }

  const controlsWrap = document.createElement("div");
  controlsWrap.id = "resultsToolbarControls";
  controlsWrap.className = "results-toolbar-controls";

  const pillsWrap = document.createElement("div");
  pillsWrap.id = "resultsFilterPills";
  pillsWrap.className = "results-filter-pills";
  pillsWrap.setAttribute("role", "group");
  pillsWrap.setAttribute("aria-label", "Quick status filter");
  pillsWrap.innerHTML = `
    <span class="pill-indicator" aria-hidden="true"></span>
    <button type="button" class="results-filter-pill" data-filter-value="all">
      All <span class="pill-count" data-pill-count="all">0</span>
    </button>
    <button type="button" class="results-filter-pill is-expired-pill" data-filter-value="expired">
      Expired <span class="pill-count" data-pill-count="expired">0</span>
    </button>
    <button type="button" class="results-filter-pill is-upcoming-pill" data-filter-value="upcoming">
      Upcoming <span class="pill-count" data-pill-count="upcoming">0</span>
    </button>
    <button type="button" class="results-filter-pill is-new-pill" data-filter-value="new">
      New cards <span class="pill-count" data-pill-count="new">0</span>
    </button>
    <button type="button" class="results-filter-pill is-soon-pill" data-filter-value="ending-soon">
      Ending soon <span class="pill-count" data-pill-count="ending-soon">0</span>
    </button>
  `;

  const searchInput = document.createElement("input");
  searchInput.id = "resultsSearchInput";
  searchInput.type = "search";
  searchInput.className = "results-search-input";
  searchInput.placeholder = "Search title, date, venue, or location…";
  searchInput.setAttribute("aria-label", "Search audited events");

  const parent = statusFilter.parentElement;
  if (parent) {
    controlsWrap.appendChild(pillsWrap);
    controlsWrap.appendChild(searchInput);
    parent.replaceChild(controlsWrap, statusFilter);
    controlsWrap.appendChild(statusFilter);
  }

  pillsWrap.addEventListener("click", event => {
    const pill = event.target.closest("[data-filter-value]");
    if (!pill || !statusFilter) return;
    statusFilter.value = pill.dataset.filterValue;
    activeChangeTag = null;
    linkIssuesOnly = false;
    renderEvents(false);
  });

  searchInput.addEventListener("input", () => {
    resultsSearchQuery = searchInput.value.trim().toLowerCase();
    renderEvents(false);
  });
}

function syncResultsFilterUi() {
  const pillsWrap = document.getElementById("resultsFilterPills");
  if (!pillsWrap) return;

  const activeFilter = statusFilter ? statusFilter.value : "all";
  const allCount = latestResults.length;
  const expiredCount = latestResults.filter(ev => ev.status === "expired").length;
  const upcomingCount = allCount - expiredCount;

  const counts = {
    all: allCount,
    expired: expiredCount,
    upcoming: upcomingCount,
    new: latestResults.filter(isNewCard).length,
    "ending-soon": latestResults.filter(isEndingSoon).length
  };

  pillsWrap.querySelectorAll("[data-pill-count]").forEach(el => {
    const key = el.getAttribute("data-pill-count");
    el.textContent = String(counts[key] ?? 0);
  });

  pillsWrap.querySelectorAll("[data-filter-value]").forEach(btn => {
    const isActive = !activeChangeTag && !linkIssuesOnly && btn.getAttribute("data-filter-value") === activeFilter;
    btn.classList.toggle("is-active", isActive);
    btn.setAttribute("aria-pressed", String(isActive));
  });
  movePillIndicator(pillsWrap);
}

// The coloured highlight glides to the active filter button.
function movePillIndicator(pillsWrap) {
  const indicator = pillsWrap?.querySelector(".pill-indicator");
  if (!indicator) return;
  const active = pillsWrap.querySelector(".results-filter-pill.is-active");
  pillsWrap.classList.add("has-indicator");
  if (!active || !active.offsetWidth) {
    indicator.classList.remove("is-visible");
    return;
  }
  const firstPlacement = !indicator.classList.contains("is-placed");
  if (firstPlacement) indicator.classList.add("no-transition");
  indicator.dataset.tone = active.dataset.filterValue;
  indicator.style.width = `${active.offsetWidth}px`;
  indicator.style.height = `${active.offsetHeight}px`;
  indicator.style.transform = `translate(${active.offsetLeft}px, ${active.offsetTop}px)`;
  indicator.classList.add("is-visible", "is-placed");
  if (firstPlacement) {
    void indicator.offsetWidth; // apply the first position without sliding
    indicator.classList.remove("no-transition");
  }
}

window.addEventListener("resize", () => {
  movePillIndicator(document.getElementById("resultsFilterPills"));
});

function addResultsUiStyles() {
  if (document.getElementById("results-modern-ui-styles")) return;

  const style = document.createElement("style");
  style.id = "results-modern-ui-styles";
  style.textContent = `
    body {
      background:
        radial-gradient(circle at 12% 0%, rgba(163, 230, 107, 0.24), transparent 34%),
        radial-gradient(circle at 90% 8%, rgba(0, 87, 61, 0.14), transparent 36%),
        radial-gradient(circle at 50% 100%, rgba(217, 152, 40, 0.08), transparent 42%),
        linear-gradient(180deg, #EBF5EE 0%, #F4F9F5 48%, #EAF3EC 100%) !important;
      color: #16261D !important;
    }

    .topbar {
      background: linear-gradient(135deg, #032D1F 0%, #064E37 58%, #106A49 100%) !important;
      border-bottom: 1px solid rgba(163, 230, 107, 0.28) !important;
      box-shadow: 0 12px 32px rgba(3, 45, 31, 0.22) !important;
    }

    .brand-mark {
      width: auto !important;
      max-width: 170px !important;
      height: 48px !important;
      flex: 0 0 auto !important;
      padding: 6px 10px !important;
      background: #FFFFFF !important;
      border: 1px solid #D9E2DB !important;
      box-shadow: 0 5px 14px rgba(20, 50, 35, 0.08) !important;
    }

    .brand-mark img {
      width: auto !important;
      max-width: 100% !important;
      height: 100% !important;
      object-fit: contain !important;
      display: block !important;
    }

    .brand-sub {
      color: rgba(235, 249, 239, 0.88) !important;
      letter-spacing: 0.01em;
    }

    .scan-panel,
    .schedule-panel {
      position: relative;
      overflow: hidden;
      min-width: 0;
      background: linear-gradient(180deg, #FFFFFF 0%, #F8FCF9 100%) !important;
      border: 1px solid #BCD4C4 !important;
      box-shadow:
        0 14px 34px rgba(4, 49, 34, 0.08),
        inset 0 1px 0 #FFFFFF !important;
    }

    .scan-panel::before,
    .schedule-panel::before {
      content: "";
      position: absolute;
      inset: 0 0 auto 0;
      height: 4px;
      background: linear-gradient(90deg, #00573D 0%, #53B85B 55%, #D99626 100%);
    }

    .schedule-panel {
      background:
        radial-gradient(circle at 100% 0%, rgba(217, 150, 38, 0.10), transparent 36%),
        linear-gradient(180deg, #FFFFFF 0%, #F7FBF8 100%) !important;
    }

    .scan-panel h2,
    .schedule-panel h2 {
      color: #043625 !important;
      font-weight: 600 !important;
      letter-spacing: -0.015em;
    }

    .scan-panel .scan-sub,
    .schedule-panel .schedule-sub {
      color: #3D5045 !important;
      line-height: 1.5;
    }

    .scan-panel input,
    .schedule-panel input,
    .schedule-panel select,
    .results-section select {
      min-width: 0;
      background: #FFFFFF !important;
      border: 1.5px solid #B5CEBE !important;
      color: #16261D !important;
      border-radius: 10px !important;
      transition: border-color 0.18s ease, box-shadow 0.18s ease, background 0.18s ease !important;
    }

    .scan-panel input:focus,
    .schedule-panel input:focus,
    .schedule-panel select:focus,
    .results-section select:focus {
      border-color: #00573D !important;
      box-shadow: 0 0 0 3px rgba(0, 87, 61, 0.14) !important;
    }

    .email-chip-box,
    .gmail-email-box {
      min-width: 0;
      background: #FFFFFF !important;
      border: 1.5px solid #B5CEBE !important;
      border-radius: 10px !important;
    }

    .email-chip-box.is-focused,
    .gmail-email-box.is-focused {
      border-color: #00573D !important;
      box-shadow: 0 0 0 3px rgba(0, 87, 61, 0.14) !important;
    }

    .email-chip {
      background: linear-gradient(135deg, #E2F5E9 0%, #D1EFE0 100%) !important;
      border-color: #7CC29B !important;
      color: #053A27 !important;
    }

    .email-chip.is-invalid {
      background: linear-gradient(135deg, #FFE4E0 0%, #FFD0C9 100%) !important;
      border-color: #E2857A !important;
      color: #9E1B14 !important;
    }

    .scan-panel button.primary-btn,
    #saveScheduleButton {
      background: linear-gradient(135deg, #006647 0%, #004E36 100%) !important;
      border: 1px solid #00422D !important;
      color: #FFFFFF !important;
      box-shadow: 0 8px 18px rgba(0, 87, 61, 0.24) !important;
    }

    .scan-panel button.primary-btn:hover,
    #saveScheduleButton:hover {
      background: linear-gradient(135deg, #0A7D58 0%, #005B3F 100%) !important;
      box-shadow: 0 12px 24px rgba(0, 87, 61, 0.30) !important;
    }

    #exportButton {
      background: linear-gradient(135deg, #106C49 0%, #084D34 100%) !important;
      border: 1px solid #063E2A !important;
      color: #FFFFFF !important;
      box-shadow: 0 6px 14px rgba(8, 77, 52, 0.22) !important;
    }

    #exportButton:hover {
      background: linear-gradient(135deg, #168258 0%, #0A5E40 100%) !important;
    }

    #disableScheduleButton {
      background: #FFF6F5 !important;
      border: 1.5px solid #E2A29A !important;
      color: #A81E17 !important;
    }

    #disableScheduleButton:hover {
      background: #FFE5E2 !important;
      border-color: #C95B4F !important;
    }

    .schedule-status {
      background: #EFF5F1 !important;
      border-color: #C2D7C9 !important;
      color: #364B3F !important;
    }

    .schedule-status.active {
      background: linear-gradient(135deg, #DCF5E7 0%, #C4ECD6 100%) !important;
      border-color: #68BC8F !important;
      color: #065736 !important;
      box-shadow: 0 4px 12px rgba(10, 115, 72, 0.14);
    }

    .results-section {
      position: static !important;
      height: auto !important;
      min-height: 0 !important;
      min-width: 0;
      max-width: 100%;
      overflow: visible !important;
      padding: 20px 22px 24px !important;
      background:
        radial-gradient(circle at 94% 0%, rgba(163, 230, 107, 0.22), transparent 36%),
        radial-gradient(circle at 4% 10%, rgba(0, 87, 61, 0.08), transparent 34%),
        linear-gradient(180deg, #F3FAF5 0%, #FFFFFF 16%, #FAFDFB 100%) !important;
      border-color: #B4CEBE !important;
      box-shadow:
        0 14px 32px rgba(4, 49, 34, 0.08),
        inset 0 1px 0 #FFFFFF !important;
      box-sizing: border-box;
    }

    .results-heading {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 6px 14px;
      margin-bottom: 14px !important;
      min-width: 0;
      max-width: 100%;
    }

    .results-heading > div {
      min-width: 0;
      flex: 1 1 220px;
    }

    .results-heading .export-controls {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 8px;
      flex: 0 1 auto;
      min-width: 0;
    }

    .results-heading .export-controls select#exportFormat,
    .results-heading .export-controls #exportButton {
      height: 40px;
      min-height: 40px;
      margin: 0 !important;
      vertical-align: middle;
      box-sizing: border-box;
    }

    .results-heading h2 {
      margin: 0 !important;
      color: #032B1E !important;
      font-weight: 700 !important;
      font-size: clamp(22px, 2.4vw, 27px);
      line-height: 1.25;
      letter-spacing: -0.015em;
    }

    .results-heading .muted {
      margin: 0 !important;
      color: #1F3328 !important;
      font-weight: 600;
      font-size: 13.5px;
      line-height: 1.4;
      overflow-wrap: anywhere;
    }

    .audit-complete-banner-left {
      display: flex;
      align-items: center;
      gap: 13px;
      flex: 1 1 220px;
      min-width: 0;
    }

    .stats-grid,
    .results-stats {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 12px;
      margin-bottom: 16px !important;
    }

    .results-section .stat-card {
      position: relative !important;
      height: auto !important;
      min-height: 0 !important;
      padding: 13px 15px !important;
      border-radius: 12px !important;
      min-width: 0;
      background: linear-gradient(180deg, #FFFFFF 0%, #F5FAF7 100%) !important;
      border: 1px solid #BED4C6 !important;
      box-shadow: 0 4px 12px rgba(4, 49, 34, 0.05) !important;
      box-sizing: border-box;
    }

    .results-section .stat-card > span {
      display: block;
      margin-bottom: 6px;
      color: #1B2E24 !important;
      font-size: 12.5px !important;
      font-weight: 800 !important;
      letter-spacing: 0.04em;
      text-transform: uppercase;
    }

    .results-section .stat-card strong {
      display: block;
      color: #032B1E !important;
      font-family: var(--font-body);
      font-size: clamp(24px, 2.6vw, 30px) !important;
      line-height: 1.1 !important;
      font-weight: 800 !important;
      font-variant-numeric: tabular-nums;
    }

    .results-section .stat-card.expired-stat {
      background: linear-gradient(155deg, #FFF6F5 0%, #FFE6E2 100%) !important;
      border-color: #E5A198 !important;
    }

    .results-section .stat-card.expired-stat strong {
      color: #B01F18 !important;
    }

    .results-section .stat-card.upcoming-stat {
      background: linear-gradient(155deg, #F2FCF6 0%, #DEF4E8 100%) !important;
      border-color: #93CBAE !important;
    }

    .results-section .stat-card.upcoming-stat strong {
      color: #07663F !important;
    }

    .results-section .stat-card.new-stat {
      background: linear-gradient(155deg, #FFFBF2 0%, #FBEFD6 100%) !important;
      border-color: #E3C58C !important;
    }

    .results-section .stat-card.new-stat::after {
      background: #C2872B !important;
    }

    .results-section .stat-card.new-stat strong {
      color: #8A5A12 !important;
    }

    .results-section .stat-card .stat-hint {
      display: block;
      margin-top: 4px;
      font-size: 12px;
      font-style: normal;
      font-weight: 700;
      line-height: 1.3;
      color: #59708F !important;
    }

    .results-section .stat-card.new-stat.is-clickable {
      cursor: pointer;
    }

    .results-section .stat-card.new-stat.is-clickable .stat-hint {
      color: #8A5A12 !important;
    }

    .results-section .stat-card.new-stat.is-clickable:hover,
    .results-section .stat-card.new-stat.is-clickable:focus-visible {
      outline: none;
      box-shadow: 0 12px 26px rgba(194, 135, 43, 0.22) !important;
    }

    .results-section .stat-card.new-stat.is-active {
      border-color: #C2872B !important;
      box-shadow: 0 0 0 2px rgba(194, 135, 43, 0.32) !important;
    }

    .results-section .filter-row {
      position: static !important;
      top: auto !important;
      z-index: auto !important;
      height: auto !important;
      min-height: 0 !important;
      max-height: none !important;
      margin: 0 0 16px !important;
      padding: 12px 14px !important;
      border-radius: 12px !important;
      display: flex !important;
      align-items: center !important;
      justify-content: space-between !important;
      flex-wrap: wrap !important;
      gap: 10px 14px !important;
      min-width: 0;
      max-width: 100%;
      background: #F4F9F5 !important;
      border: 1px solid #C2D7C9 !important;
      box-shadow: none !important;
      box-sizing: border-box;
    }

    .filter-row > div {
      min-width: 0;
      flex: 1 1 180px;
    }

    .results-section .filter-row h3 {
      margin: 0 !important;
      color: #043625 !important;
      font-size: 15px !important;
      font-weight: 600 !important;
      line-height: 1.3 !important;
      letter-spacing: -0.01em;
    }

    .results-section .filter-row .muted {
      margin: 2px 0 0 !important;
      color: #3C4F44 !important;
      font-size: 12px !important;
      line-height: 1.35 !important;
    }

    .results-toolbar-controls {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      justify-content: flex-end;
      gap: 8px;
      min-width: 0;
      max-width: 100%;
      flex: 1 1 320px;
    }

    .results-filter-pills {
      display: inline-flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 4px;
      max-width: 100%;
      padding: 3px;
      border: 1px solid #B8CFC0;
      border-radius: 10px;
      background: #EBF4EE;
    }

    .results-filter-pill {
      min-height: 32px;
      padding: 5px 10px;
      border: 1px solid transparent;
      border-radius: 7px;
      background: transparent;
      color: #1F3227;
      font-size: 12px;
      font-weight: 700;
      line-height: 1.2;
      box-shadow: none;
      gap: 5px;
      white-space: nowrap;
      cursor: pointer;
    }

    .results-filter-pill:hover {
      background: #FFFFFF;
      border-color: #B4CCB9;
      color: #043625;
    }

    .results-filter-pill.is-active {
      background: linear-gradient(135deg, #006647 0%, #004A33 100%);
      border-color: #004A33;
      color: #FFFFFF;
    }

    .results-filter-pill.is-expired-pill.is-active {
      background: linear-gradient(135deg, #C82E26 0%, #9E1E17 100%);
      border-color: #9E1E17;
      color: #FFFFFF;
    }

    .results-filter-pill.is-upcoming-pill.is-active {
      background: linear-gradient(135deg, #0D7E50 0%, #075B38 100%);
      border-color: #075B38;
      color: #FFFFFF;
    }

    .results-filter-pill.is-soon-pill.is-active {
      background: linear-gradient(135deg, #7A4FA6 0%, #5B3480 100%);
      border-color: #4A2A69;
      color: #FFFFFF;
    }

    .results-filter-pill.is-new-pill.is-active {
      background: linear-gradient(135deg, #D99A2B 0%, #B8791F 100%);
      border-color: #9C6618;
      color: #FFFFFF;
    }

    .results-filter-pill .pill-count {
      padding: 1px 6px;
      border-radius: 999px;
      background: rgba(4, 54, 37, 0.12);
      color: inherit;
      font-size: 10.5px;
      font-weight: 800;
      font-variant-numeric: tabular-nums;
    }

    .results-filter-pill.is-active .pill-count {
      background: rgba(255, 255, 255, 0.25);
      color: #FFFFFF;
    }

    input.results-search-input {
      width: auto;
      flex: 1 1 180px;
      min-width: 150px;
      max-width: 260px;
      height: 38px;
      min-height: 38px;
      padding: 6px 12px;
      border: 1.5px solid #B3CCB9;
      border-radius: 9px;
      background: #FFFFFF;
      color: #16261D;
      font-size: 13px;
      font-weight: 500;
      box-sizing: border-box;
    }

    input.results-search-input:focus {
      border-color: #00573D;
      box-shadow: 0 0 0 3px rgba(0, 87, 61, 0.14);
      outline: none;
    }

    .results-section select#statusFilter {
      height: 38px;
      min-height: 38px;
      padding: 6px 10px;
      font-size: 13px;
      box-sizing: border-box;
    }

    .results-section .event-list {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 14px;
      align-items: stretch;
      min-width: 0;
      max-width: 100%;
    }

    .results-section .event-list > .empty-state {
      grid-column: 1 / -1;
      padding: 24px 16px;
      text-align: center;
      border: 1px dashed #B5CEBE;
      border-radius: 12px;
      background: #F7FBF8;
      color: #3D5045;
      font-size: 14px;
      line-height: 1.5;
    }

    .results-section .event-card {
      position: relative;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      height: auto !important;
      min-height: 0 !important;
      margin: 0 !important;
      padding: 16px 18px !important;
      min-width: 0;
      max-width: 100%;
      background: #FFFFFF !important;
      border: 1px solid #C2D7C9 !important;
      border-radius: 14px !important;
      box-shadow: 0 4px 14px rgba(4, 49, 34, 0.05) !important;
      box-sizing: border-box;
    }

    .results-section .event-card.expired {
      border-left: 4px solid #C82E26 !important;
      background: linear-gradient(180deg, #FFFFFF 0%, #FFF8F7 100%) !important;
    }

    .results-section .event-card.upcoming {
      border-left: 4px solid #0D7E50 !important;
      background: linear-gradient(180deg, #FFFFFF 0%, #F7FCF9 100%) !important;
    }

    .results-section .event-card:hover {
      border-color: #84AC92 !important;
      box-shadow: 0 10px 24px rgba(4, 49, 34, 0.10) !important;
    }

    .results-section .card-top {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 10px;
      margin-bottom: 8px;
      min-width: 0;
    }

    .card-top > div {
      min-width: 0;
      flex: 1 1 160px;
    }

    .results-section .event-card h4,
    .results-section .event-card h3 {
      margin: 0 !important;
      color: #043625 !important;
      font-size: 16px !important;
      line-height: 1.35 !important;
      font-weight: 600 !important;
      letter-spacing: -0.01em;
      overflow-wrap: anywhere;
    }

    .results-section .event-card .event-description,
    .results-section .event-card .event-summary {
      margin: 0 0 12px !important;
      color: #233329 !important;
      font-size: 13.5px !important;
      line-height: 1.52 !important;
      font-weight: 400;
      overflow-wrap: anywhere;
    }

    .results-section .event-card .event-details {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
      gap: 8px;
      margin-bottom: 12px;
      min-width: 0;
    }

    .results-section .event-card .event-details .detail {
      min-width: 0;
      max-width: 100%;
      padding: 7px 10px;
      border-radius: 8px;
      background: #EEF5F0;
      border: 1px solid #D5E4DA;
      color: #1A2B21 !important;
      font-size: 12.5px;
      line-height: 1.38;
      font-weight: 500;
      overflow-wrap: anywhere;
    }

    .results-section .event-card .event-details .detail b {
      display: block;
      margin-bottom: 2px;
      color: #05422C !important;
      font-size: 11px;
      font-weight: 700;
      letter-spacing: 0.02em;
      text-transform: uppercase;
    }

    .event-card-badges {
      display: inline-flex;
      align-items: center;
      flex-wrap: wrap;
      justify-content: flex-end;
      gap: 6px;
      max-width: 100%;
      min-width: 0;
      flex: 0 1 auto;
    }

    .event-finding-tag {
      display: inline-flex;
      align-items: center;
      max-width: 100%;
      padding: 4px 8px;
      border-radius: 999px;
      background: linear-gradient(135deg, #FFF3CE 0%, #FFE49E 100%);
      border: 1px solid #E0AE38;
      color: #854B00;
      font-size: 11px;
      font-weight: 700;
      line-height: 1.25;
      white-space: nowrap;
    }

    .results-section .status {
      display: inline-flex;
      align-items: center;
      padding: 4px 9px;
      border-radius: 999px;
      font-size: 11.5px;
      font-weight: 700;
      line-height: 1.25;
      white-space: nowrap;
    }

    .results-section .status.expired {
      background: linear-gradient(135deg, #FFE6E2 0%, #FFD2CB 100%) !important;
      border: 1px solid #E28F84 !important;
      color: #A81E17 !important;
    }

    .results-section .status.upcoming {
      background: linear-gradient(135deg, #E0F7EA 0%, #C5EED8 100%) !important;
      border: 1px solid #7CC29B !important;
      color: #07663F !important;
    }

    .results-section .event-card-footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 8px 12px;
      margin-top: auto !important;
      padding-top: 11px !important;
      min-width: 0;
      border-top: 1px solid #DAE6DD !important;
    }

    .results-section .event-card-location {
      flex: 1 1 160px;
      min-width: 0;
      max-width: 100%;
      color: #32453A !important;
      font-size: 12px;
      line-height: 1.4;
      font-weight: 600;
      overflow-wrap: anywhere;
    }

    .modern-email-toast,
    .scan-live-status,
    .audit-complete-banner {
      max-width: 100%;
      min-width: 0;
    }

    @media (max-width: 960px) {
      .results-section .event-list {
        grid-template-columns: minmax(0, 1fr);
      }
    }

    @media (max-width: 900px) {
      .results-section {
        padding: 16px 16px 20px !important;
      }

      .audit-complete-banner-left {
        flex: 1 1 160px;
        gap: 11px;
      }

      .results-heading > div {
        flex: 1 1 160px;
      }

      .filter-row > div {
        flex: 1 1 120px;
      }

      .card-top > div {
        flex: 1 1 120px;
      }

      .results-section .event-card-location {
        flex: 1 1 110px;
      }

      .results-toolbar-controls {
        flex: 1 1 100%;
        justify-content: flex-start;
      }

      input.results-search-input {
        flex: 1 1 200px;
        max-width: none;
      }

      .event-modal-actions {
        max-width: 320px;
      }
    }

    @media (max-width: 640px) {
      .results-section {
        padding: 14px 12px 18px !important;
      }

      .audit-complete-banner-left {
        flex: 1 1 110px;
        gap: 10px;
      }

      .results-heading > div {
        flex: 1 1 110px;
      }

      .results-heading .export-controls {
        flex: 1 1 100%;
        width: 100%;
        align-items: stretch;
      }

      .results-heading .export-controls select#exportFormat {
        flex: 1 1 40px;
        min-width: 0;
      }

      .results-heading .export-controls #exportButton {
        flex: 0 0 auto;
        white-space: nowrap;
      }

      .results-heading h2 {
        font-size: 19px;
      }

      .stats-grid,
      .results-stats {
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 8px;
      }

      .results-section .stat-card {
        padding: 10px !important;
      }

      .results-section .stat-card > span {
        font-size: 11.5px !important;
      }

      .results-section .stat-card strong {
        font-size: 22px !important;
      }

      .results-section .filter-row {
        position: static !important;
        top: auto !important;
        z-index: auto !important;
        padding: 10px 12px !important;
        gap: 8px;
        background: rgba(244, 249, 245, 0.96) !important;
        backdrop-filter: blur(8px);
        border-color: #AECAB8 !important;
        box-shadow: 0 8px 20px rgba(4, 49, 34, 0.12) !important;
      }

      .filter-row > div {
        flex: 1 1 70px;
      }

      .results-section .filter-row h3 {
        font-size: 14px !important;
      }

      .results-section .filter-row .muted {
        font-size: 11.5px !important;
      }

      .results-toolbar-controls {
        width: 100%;
        flex: 1 1 100%;
        justify-content: flex-start;
        gap: 8px;
      }

      .results-filter-pills {
        width: 100%;
        justify-content: space-between;
      }

      .results-filter-pill {
        flex: 1 1 auto;
        justify-content: center;
        min-height: 34px;
        padding: 5px 8px;
        font-size: 12px;
      }

      input.results-search-input,
      .results-section select#statusFilter {
        flex: 1 1 100%;
        width: 100%;
        max-width: none;
        min-width: 0;
        height: 38px;
        min-height: 38px;
      }

      .results-section .card-top {
        flex-direction: column;
        align-items: stretch;
        gap: 6px;
      }

      .card-top > div {
        flex: 1 1 40px;
      }

      .results-section .event-card h4,
      .results-section .event-card h3 {
        font-size: 15px !important;
      }

      .results-section .event-card .event-description,
      .results-section .event-card .event-summary {
        font-size: 13px !important;
      }

      .event-card-badges {
        justify-content: flex-start;
      }

      .results-section .event-card .event-details {
        grid-template-columns: minmax(0, 1fr);
        gap: 6px;
      }

      .results-section .event-card-location {
        flex: 1 1 10px;
        font-size: 11.5px;
      }

      .event-modal-actions {
        max-width: 220px;
      }

      .modern-email-toast,
      .scan-live-status,
      .audit-complete-banner {
        flex-direction: column;
        align-items: flex-start;
        padding: 12px 14px;
        border-radius: 12px;
      }
    }

    @media (max-width: 375px) {
      .results-section {
        padding: 12px 10px 16px !important;
      }

      .audit-complete-banner-left {
        display: flex;
        align-items: center;
        gap: 13px;
        flex: 1 1 80px;
        min-width: 0;
      }

      .results-heading > div {
        min-width: 0;
        flex: 1 1 0px;
      }

      .results-heading .export-controls select#exportFormat,
      .results-heading .export-controls #exportButton {
        flex: 1 1 100%;
        
      }

      .results-heading h2 {
        font-size: 18px;
      }

      .stats-grid,
      .results-stats {
        grid-template-columns: minmax(0, 1fr);
        gap: 8px;
      }

      .results-section .filter-row {
        position: static !important;
        top: auto !important;
        z-index: auto !important;
        padding: 9px 10px !important;
      }

      .filter-row > div {
        min-width: 0;
        flex: 1 1 40px;
      }

      .results-filter-pill {
        padding: 5px 7px;
        font-size: 11px;
        gap: 4px;
      }

      .results-filter-pill .pill-count {
        padding: 1px 5px;
        font-size: 10px;
      }

      .card-top > div {
        min-width: 0;
        flex: 1 1 40px;
      }

      .event-finding-tag {
        font-size: 10.5px;
        padding: 3px 7px;
      }

      .results-section .event-card {
        padding: 13px 14px !important;
      }

      .results-section .event-card-location {
        flex: 1 1 10px;
        min-width: 0;
        max-width: 100%;
        color: #32453A !important;
        font-size: 12px;
        line-height: 1.4;
        font-weight: 600;
        overflow-wrap: anywhere;
      }

      .event-modal-actions {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 8px;
        max-width: 140px;
      }

      .modern-email-toast,
      .scan-live-status,
      .audit-complete-banner {
        padding: 11px 12px;
        gap: 8px;
      }
    }
  `;
  document.head.appendChild(style);
}

addResultsUiStyles();
ensureResultsToolbarExtras();

/* Modal styles */

function addModalStyles() {
  if (document.getElementById("event-modal-styles")) return;

  const style = document.createElement("style");
  style.id = "event-modal-styles";

  style.textContent = `
    @keyframes eventModalPopIn {
      from {
        opacity: 0;
        transform: translateY(8px) scale(0.985);
      }
      to {
        opacity: 1;
        transform: translateY(0) scale(1);
      }
    }

    .event-modal-overlay {
      position: fixed;
      inset: 0;
      z-index: 9998;
      display: none;
      align-items: center;
      justify-content: center;
      padding: 16px;
      overflow-y: auto;
      overscroll-behavior: contain;
      background: rgba(15, 29, 23, 0.65);
      backdrop-filter: blur(4px);
    }

    .event-modal-overlay.is-open {
      display: flex;
    }

    .event-modal {
      position: relative;
      width: min(640px, 100%);
      max-width: 100%;
      min-width: 0;
      max-height: calc(100dvh - 32px);
      overflow-y: auto;
      overflow-x: hidden;
      overscroll-behavior: contain;
      padding: 18px 22px 20px;
      border-radius: 14px;
      border: 1px solid #C8D9CD;
      background: #fff;
      color: #2B3830;
      box-shadow: 0 20px 50px rgba(0, 0, 0, 0.22);
      box-sizing: border-box;
      animation: eventModalPopIn 180ms cubic-bezier(0.22, 1, 0.36, 1) both;
    }

    .event-modal-header {
      position: sticky;
      top: -18px;
      z-index: 2;
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 12px;
      min-width: 0;
      background: #ffffff;
      margin: 0 0 14px;
      padding: 2px 0 12px;
      border-bottom: 1px solid #dce6df;
    }

    .event-modal-heading {
      min-width: 0;
      flex: 1 1 auto;
    }

    .event-modal-heading h2 {
      margin: 0 0 6px;
      color: #053827;
      font-size: clamp(18px, 2vw, 21px);
      line-height: 1.28;
      overflow-wrap: anywhere;
    }

    .event-modal-close {
      flex: 0 0 34px;
      margin-left: auto;
      width: 34px;
      height: 34px;
      min-height: 34px;
      padding: 0;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      border: 1px solid #cddbd1;
      border-radius: 50%;
      background: #eef5f0;
      color: #053827 !important;
      font-size: 22px;
      line-height: 1;
      cursor: pointer;
    }

    .event-modal-close:hover {
      background: #00573d;
      color: #ffffff !important;
    }

    .event-modal-close:focus-visible {
      outline: 2px solid #6c7e44;
      outline-offset: 2px;
    }

    .event-modal-body {
      min-width: 0;
    }

    .event-modal-section {
      min-width: 0;
      margin: 0 0 16px;
    }

    .event-modal-section:last-child {
      margin-bottom: 0;
    }

    .event-modal-section h3 {
      margin: 0 0 8px;
      color: #053827;
      font-size: 14.5px;
      line-height: 1.35;
      overflow-wrap: break-word;
    }

    .event-modal-section > p {
      margin: 0;
      color: #28382E;
      font-size: 13.5px;
      line-height: 1.55;
      overflow-wrap: anywhere;
    }

    .event-modal-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 10px;
    }

    .event-modal-field {
      min-width: 0;
      padding: 9px 12px;
      border: 1px solid #d7e4db;
      border-radius: 9px;
      background: #f5f9f6;
      overflow-wrap: anywhere;
    }

    .event-modal-field b {
      display: block;
      margin-bottom: 3px;
      color: #485b4f;
      font-size: 11px;
      font-weight: 700;
    }

    .event-modal-field span,
    .event-modal-field a {
      color: #1F2F25;
      font-size: 13px;
      line-height: 1.4;
      overflow-wrap: anywhere;
    }

    .event-modal-field a,
    .event-modal-link {
      color: #00573d;
      text-decoration: underline;
      text-underline-offset: 3px;
    }

    .event-modal-field a:hover,
    .event-modal-link:hover {
      color: #6c7e44;
    }

    .event-modal-findings {
      margin: 0;
      padding: 10px 14px 10px 28px;
      border: 1px solid #ebd089;
      border-radius: 9px;
      background: #fff7e0;
      color: #36290d;
      font-size: 13px;
      line-height: 1.55;
      overflow-wrap: anywhere;
    }

    .event-modal-findings li + li {
      margin-top: 5px;
    }

    .event-modal-actions {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 10px;
      min-width: 0;
    }

    .event-modal-action {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      max-width: 100%;
      min-height: 36px;
      padding: 7px 14px;
      border: 1px solid #00573d;
      border-radius: 8px;
      background: #00573d;
      color: #fff;
      font-size: 13px;
      font-weight: 700;
      text-decoration: none;
      cursor: pointer;
      white-space: nowrap;
      box-sizing: border-box;
    }

    .event-modal-action:hover {
      border-color: #6c7e44;
      background: #6c7e44;
      color: #fff;
    }

    .event-modal-muted {
      margin: 0;
      color: #55665b;
      font-size: 12.5px;
      line-height: 1.45;
      overflow-wrap: anywhere;
    }

    .event-screenshot-overlay {
      z-index: 10000;
    }

    .event-screenshot-modal {
      width: min(860px, 100%);
      max-height: calc(100dvh - 32px);
      padding: 16px 18px 18px;
    }

    .event-screenshot-modal .event-modal-header {
      top: -16px;
      align-items: center;
      margin-bottom: 12px;
      padding-bottom: 10px;
    }

    .event-screenshot-modal .event-modal-header h2 {
      margin: 0;
      font-size: clamp(15px, 1.8vw, 18px);
    }

    .event-screenshot-image-wrap {
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 120px;
      max-height: calc(100dvh - 125px);
      max-width: 100%;
      overflow: auto;
      border-radius: 8px;
      background: #f1f3f0;
    }

    .event-screenshot-image-wrap img {
      display: block;
      max-width: 100%;
      width: auto;
      height: auto;
      max-height: calc(100dvh - 135px);
      object-fit: contain;
    }

    .event-view-details {
      flex: 0 0 auto;
      max-width: 100%;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      padding: 8px 14px;
      border: 1px solid #004A33;
      border-radius: 8px;
      background: linear-gradient(135deg, #006647 0%, #004A33 100%);
      color: #ffffff;
      font-size: 13px;
      font-weight: 700;
      line-height: 1.2;
      text-decoration: none !important;
      cursor: pointer;
      white-space: nowrap;
      box-sizing: border-box;
      box-shadow: 0 4px 10px rgba(0, 87, 61, 0.18);
      transition: transform 0.15s ease, box-shadow 0.18s ease, background 0.18s ease;
    }

    .event-view-details:hover,
    .event-view-details:focus-visible {
      color: #ffffff !important;
      background: linear-gradient(135deg, #0B7D59 0%, #00593D 100%);
      border-color: #00593D;
      transform: translateY(-1px);
      box-shadow: 0 7px 16px rgba(0, 87, 61, 0.24);
      text-decoration: none;
      outline: none;
    }

    body.event-modal-open {
      overflow: hidden;
    }

    @media (prefers-reduced-motion: reduce) {
      .event-modal {
        animation: none !important;
      }
    }

    @media (max-width: 900px) {
      .event-modal-overlay {
        padding: 14px;
      }

      .event-modal {
        width: min(600px, 100%);
        max-height: calc(100dvh - 28px);
        padding: 16px 18px 18px;
      }

      .event-modal-header {
        top: -16px;
      }

      .event-modal-grid {
        gap: 9px;
      }

      .event-screenshot-modal {
        width: min(760px, 100%);
        padding: 14px 16px 16px;
      }

      .event-screenshot-modal .event-modal-header {
        top: -14px;
      }
    }

    @media (max-width: 640px) {
      .event-modal-overlay {
        padding: 10px;
      }

      .event-modal {
        width: 100%;
        padding: 14px 14px 16px;
        max-height: calc(100dvh - 20px);
        border-radius: 12px;
      }

      .event-modal-header {
        top: -14px;
        gap: 10px;
        margin-bottom: 12px;
        padding-bottom: 10px;
      }

      .event-modal-heading h2 {
        font-size: 17px;
      }

      .event-modal-close {
        flex: 0 0 32px;
        width: 32px;
        height: 32px;
        min-height: 32px;
        font-size: 20px;
      }

      .event-modal-grid {
        grid-template-columns: minmax(0, 1fr);
        gap: 8px;
      }

      .event-modal-findings {
        padding: 9px 12px 9px 26px;
        font-size: 12.5px;
      }

      .event-modal-action {
        width: 100%;
        white-space: normal;
        text-align: center;
      }

      .event-screenshot-modal {
        padding: 12px;
      }

      .event-screenshot-modal .event-modal-header {
        top: -12px;
      }

      .event-screenshot-image-wrap {
        min-height: 110px;
        max-height: calc(100dvh - 105px);
      }

      .event-screenshot-image-wrap img {
        max-height: calc(100dvh - 115px);
      }

      .event-card-footer {
        flex-direction: column;
        align-items: stretch;
        gap: 8px;
      }

      .event-view-details {
        width: 100%;
      }
    }

    @media (max-width: 375px) {
      .event-modal-overlay {
        padding: 8px;
      }

      .event-modal {
        padding: 12px 11px 14px;
        max-height: calc(100dvh - 16px);
        border-radius: 10px;
      }

      .event-modal-header {
        top: -12px;
        gap: 8px;
        margin-bottom: 10px;
        padding-bottom: 9px;
      }

      .event-modal-heading h2 {
        font-size: 16px;
      }

      .event-modal-section {
        margin-bottom: 12px;
      }

      .event-modal-section h3 {
        margin-bottom: 6px;
        font-size: 14px;
      }

      .event-modal-field {
        padding: 8px 10px;
      }

      .event-modal-action {
        min-height: 36px;
        padding: 7px 12px;
        font-size: 12.5px;
      }
    }
  `;

  document.head.appendChild(style);
}

/* Create modal elements */

function createModal(id, extraClass = "") {
  let modal = document.getElementById(id);

  if (modal) return modal;

  modal = document.createElement("div");
  modal.id = id;
  modal.className = `event-modal-overlay ${extraClass}`.trim();
  modal.setAttribute("aria-hidden", "true");

  modal.innerHTML = `
    <div class="event-modal" role="dialog" aria-modal="true">
      <div class="event-modal-header">
        <div class="event-modal-heading"></div>
        <button type="button" class="event-modal-close" aria-label="Close dialog">×</button>
      </div>
      <div class="event-modal-body"></div>
    </div>
  `;

  document.body.appendChild(modal);

  modal.addEventListener("click", event => {
    if (event.target === modal) {
      closeModal(modal);
    }
  });

  modal.querySelector(".event-modal-close").addEventListener("click", () => {
    closeModal(modal);
  });

  return modal;
}

function openModal(modal) {
  modal.classList.add("is-open");
  modal.setAttribute("aria-hidden", "false");
  document.body.classList.add("event-modal-open");

  const closeButton = modal.querySelector(".event-modal-close");

  if (closeButton) closeButton.focus();
}

function closeModal(modal) {
  modal.classList.remove("is-open");
  modal.setAttribute("aria-hidden", "true");

  if (!document.querySelector(".event-modal-overlay.is-open")) {
    document.body.classList.remove("event-modal-open");
  }
}

function closeAllModals() {
  document.querySelectorAll(".event-modal-overlay.is-open").forEach(modal => {
    closeModal(modal);
  });
}

document.addEventListener("keydown", event => {
  if (event.key === "Escape") {
    closeAllModals();
  }
});

addModalStyles();

const eventDetailsModal = createModal("eventDetailsModal");
const screenshotModal = createModal(
  "eventScreenshotModal",
  "event-screenshot-overlay"
);

eventDetailsModal.querySelector(".event-modal").setAttribute(
  "aria-labelledby",
  "eventDetailsTitle"
);

screenshotModal.querySelector(".event-modal").classList.add(
  "event-screenshot-modal"
);

/* Screenshot popup */

function openScreenshot(url, title) {
  const safeUrl = getSafeUrl(url);

  const heading = screenshotModal.querySelector(".event-modal-heading");
  const body = screenshotModal.querySelector(".event-modal-body");

  heading.innerHTML = `
    <h2>${escapeHtml(title || "Event screenshot")}</h2>
  `;

  if (!safeUrl) {
    body.innerHTML = `
      <p class="event-modal-muted">Screenshot unavailable.</p>
    `;
    openModal(screenshotModal);
    return;
  }

  body.innerHTML = `
    <div class="event-screenshot-image-wrap">
      <img
        src="${escapeHtml(safeUrl)}"
        alt="Captured event card screenshot"
      >
    </div>
  `;

  const image = body.querySelector("img");

  if (image) {
    image.addEventListener(
      "error",
      () => {
        const currentImg = screenshotModal.querySelector(".event-screenshot-image-wrap img");
        if (currentImg && currentImg.src === safeUrl) {
          body.innerHTML = `
            <p class="event-modal-muted">
              Screenshot unavailable. The saved image could not be loaded.
            </p>
          `;
        }
      },
      { once: true }
    );
  }

  openModal(screenshotModal);
}

/* Event details popup */

function openEventDetails(event) {
  const heading = eventDetailsModal.querySelector(".event-modal-heading");
  const body = eventDetailsModal.querySelector(".event-modal-body");

  const title = cleanDisplay(event.title) || "Untitled event";
  const pageLocation = getActualPageLocation(event);
  const findings = getAuditFindings(event);
  const registrationUrl = getSafeUrl(event.registrationUrl);
  const screenshotUrl = getEventScreenshotUrl(event);

  const status = event.status === "expired" ? "expired" : "upcoming";
  const statusLabel = getStatusLabel(status);

  heading.innerHTML = `
    <h2 id="eventDetailsTitle">${escapeHtml(title)}</h2>
    <span class="status ${escapeHtml(status)}">
      ${escapeHtml(statusLabel)}
    </span>
  `;

  const findingsContent = findings.length
    ? `
      <ul class="event-modal-findings">
        ${findings.map(item => `<li>${escapeHtml(item)}</li>`).join("")}
      </ul>
    `
    : `
      <p class="event-modal-muted">
        No additional audit findings recorded.
      </p>
    `;

  const registrationContent = registrationUrl
    ? `
      <a class="event-modal-action"
         href="${escapeHtml(registrationUrl)}"
         target="_blank"
         rel="noopener noreferrer">
        Registration Link ↗
      </a>
    `
    : `
      <span class="event-modal-muted">Registration link unavailable.</span>
    `;

  const screenshotContent = screenshotUrl
    ? `
      <button
        type="button"
        class="event-modal-action"
        id="viewEventScreenshot"
      >
        View Screenshot ↗
      </button>
    `
    : `
      <span class="event-modal-muted">Screenshot unavailable.</span>
    `;

  body.innerHTML = `
    <section class="event-modal-section">
      <h3>Event Information</h3>

      <div class="event-modal-grid">
        <div class="event-modal-field">
          <b>Status</b>
          <span>${escapeHtml(statusLabel)}</span>
        </div>

        <div class="event-modal-field">
          <b>Event date</b>
          <span>${escapeHtml(cleanDisplay(event.date) || "Not available")}</span>
        </div>

        <div class="event-modal-field">
          <b>Venue</b>
          <span>${escapeHtml(cleanDisplay(event.venue) || "Not available")}</span>
        </div>

        <div class="event-modal-field">
          <b>CE credit</b>
          <span>${escapeHtml(cleanDisplay(event.credit) || "Not available")}</span>
        </div>

        <div class="event-modal-field">
          <b>Tab</b>
          <span>${escapeHtml(cleanDisplay(event.tab) || "—")}</span>
        </div>

        <div class="event-modal-field">
          <b>Accordion</b>
          <span>${escapeHtml(cleanDisplay(event.accordion) || "—")}</span>
        </div>

        <div class="event-modal-field">
          <b>Page location</b>
          <span>${escapeHtml(pageLocation || "—")}</span>
        </div>
      </div>
    </section>

    <section class="event-modal-section">
      <h3>Description</h3>
      <p>${escapeHtml(cleanDisplay(event.description) || "No description available.")}</p>
    </section>

    <section class="event-modal-section">
      <h3>Audit Findings</h3>
      ${findingsContent}
    </section>

    <section class="event-modal-section">
      <h3>Registration Link</h3>

      <div class="event-modal-actions">
        ${registrationContent}
      </div>
      ${hasLinkIssue(event)
        ? `<p class="registration-link-problem"><strong>Link issue:</strong> ${escapeHtml(describeLinkIssue(event))}</p>`
        : ""}
      ${event.registrationLinkNote
        ? `<p class="event-modal-muted registration-link-note">${escapeHtml(event.registrationLinkNote)}</p>`
        : ""}
    </section>

    <section class="event-modal-section">
      <h3>Event Screenshot</h3>
      <div class="event-modal-actions">
        ${screenshotContent}
      </div>
    </section>
  `;

  const screenshotButton = body.querySelector("#viewEventScreenshot");

  if (screenshotButton) {
    screenshotButton.addEventListener("click", () => {
      openScreenshot(screenshotUrl, title);
    });
  }

  openModal(eventDetailsModal);
}

/* Event cards */

function renderEvents(animateCards = false) {
  if (!eventList) return;

  ensureResultsToolbarExtras();
  syncResultsFilterUi();
  syncChangeChips();

  const filter = statusFilter ? statusFilter.value : "all";
  const query = resultsSearchQuery;

  const events = latestResults
    .map((event, index) => ({ event, index }))
    .filter(({ event }) => {
      const normalizedStatus = event.status === "expired" ? "expired" : "upcoming";
      if (activeChangeTag) {
        if (!getChangeTags(event).includes(activeChangeTag)) return false;
      } else if (linkIssuesOnly) {
        if (!hasLinkIssue(event)) return false;
      } else if (filter === "new") {
        if (!isNewCard(event)) return false;
      } else if (filter === "ending-soon") {
        if (!isEndingSoon(event)) return false;
      } else if (filter !== "all" && normalizedStatus !== filter) {
        return false;
      }

      if (!query) return true;

      const haystack = [
        event.title,
        event.date,
        event.venue,
        event.credit,
        event.tab,
        event.accordion,
        getActualPageLocation(event),
        event.description,
        getAuditFindings(event).join(" ")
      ]
        .map(part => cleanDisplay(part).toLowerCase())
        .join(" ");

      return haystack.includes(query);
    });

  renderLinkIssueSummary(linkIssuesOnly && !activeChangeTag);
  syncLinkIssueAlert();
  syncNewStatCard();
  syncSoonStatHint();

  if (!events.length) {
    eventList.innerHTML =
      '<div class="empty-state">No event cards match this filter or search.</div>';
    return;
  }

  renderGroupedEvents(events, animateCards);
}

/* Event list grouped by page section (folded sections) */

// Open/closed state of each section, kept while filtering and re-rendering.
const openEventGroups = new Set();
let eventGroupCards = new Map();
let eventGroupsAnimate = false;

function titleCaseIfUpper(text) {
  const value = cleanDisplay(text);
  if (!value || value !== value.toUpperCase()) return value;
  return value.toLowerCase().replace(/\b([a-z])/g, letter => letter.toUpperCase());
}

function splitPageLocation(event) {
  const location = getActualPageLocation(event);
  if (!location) return { section: FEATURED_LOCATION, sub: "" };
  const parts = location.split(" / ").map(part => part.trim()).filter(Boolean);
  return {
    section: titleCaseIfUpper(parts[0]) || FEATURED_LOCATION,
    sub: parts.slice(1).join(" / ")
  };
}

function isEventListNarrowed() {
  const filter = statusFilter ? statusFilter.value : "all";
  return Boolean(activeChangeTag || linkIssuesOnly || resultsSearchQuery || filter !== "all");
}

function groupBadgesHtml(items) {
  const count = (test) => items.filter(({ event }) => test(event)).length;
  const isNew = count(isNewCard);
  const expired = count(event => event.status === "expired");
  const broken = count(hasLinkIssue);
  const soon = count(isEndingSoon);
  return [
    isNew ? `<span class="event-group-badge is-new">${isNew} new</span>` : "",
    soon ? `<span class="event-group-badge is-soon">${soon} ending soon</span>` : "",
    expired ? `<span class="event-group-badge is-expired">${expired} expired</span>` : "",
    broken ? `<span class="event-group-badge is-broken">${broken} broken link${broken === 1 ? "" : "s"}</span>` : ""
  ].join("");
}

function renderGroupedEvents(events, animateCards) {
  eventGroupsAnimate = animateCards;
  const narrowed = isEventListNarrowed();

  // section -> { items, subs: Map(sub -> items) } in page order
  const sections = new Map();
  for (const item of events) {
    const { section, sub } = splitPageLocation(item.event);
    if (!sections.has(section)) sections.set(section, { items: [], subs: new Map() });
    const entry = sections.get(section);
    entry.items.push(item);
    if (sub) {
      if (!entry.subs.has(sub)) entry.subs.set(sub, []);
      entry.subs.get(sub).push(item);
    }
  }

  eventGroupCards = new Map();
  const groupHtml = (key, label, items, level, innerHtml) => {
    const open = narrowed || openEventGroups.has(key);
    return `
      <details class="event-group level-${level}" data-group-key="${escapeHtml(key)}"${open ? " open" : ""}>
        <summary>
          <span class="event-group-chevron" aria-hidden="true"></span>
          <span class="event-group-name">${escapeHtml(label)}</span>
          <span class="event-group-count">${items.length} event${items.length === 1 ? "" : "s"}</span>
          <span class="event-group-badges">${groupBadgesHtml(items)}</span>
        </summary>
        <div class="event-group-body">${open ? innerHtml() : ""}</div>
      </details>`;
  };

  const sectionHtml = [...sections.entries()].map(([section, entry]) => {
    const key = `s:${section}`;
    // Sections split into sub-groups (e.g. one per state) when every card has one.
    const useSubs = entry.subs.size > 1 && [...entry.subs.values()].reduce((n, list) => n + list.length, 0) === entry.items.length;

    if (!useSubs) {
      const inner = () => `<div class="event-group-cards">${entry.items.map(buildEventCard).join("")}</div>`;
      eventGroupCards.set(key, inner);
      return groupHtml(key, section, entry.items, 1, inner);
    }

    const inner = () => `<div class="event-subgroups">${[...entry.subs.entries()].map(([sub, items]) => {
      const subKey = `${key}>${sub}`;
      const subInner = () => `<div class="event-group-cards">${items.map(buildEventCard).join("")}</div>`;
      eventGroupCards.set(subKey, subInner);
      return groupHtml(subKey, sub, items, 2, subInner);
    }).join("")}</div>`;
    eventGroupCards.set(key, inner);
    return groupHtml(key, section, entry.items, 1, inner);
  }).join("");

  const sectionCount = sections.size;
  eventList.classList.add("is-grouped");
  eventList.innerHTML = `
    <div class="event-groups-bar">
      <span>${events.length} event${events.length === 1 ? "" : "s"} in ${sectionCount} page section${sectionCount === 1 ? "" : "s"}${narrowed ? " · showing matches" : " · open a section to see its events"}</span>
      <span class="event-groups-actions">
        <button type="button" class="event-groups-toggle" data-groups-action="open">Expand all</button>
        <button type="button" class="event-groups-toggle" data-groups-action="close">Collapse all</button>
      </span>
    </div>
    ${sectionHtml}
  `;
}

function fillEventGroup(details) {
  const body = details.querySelector(":scope > .event-group-body");
  const build = eventGroupCards.get(details.dataset.groupKey);
  if (body && build && !body.childElementCount) body.innerHTML = build();
}

if (eventList) {
  // Draw a section's cards the first time it is opened, and remember the state.
  eventList.addEventListener("toggle", event => {
    const details = event.target;
    if (!(details instanceof HTMLDetailsElement) || !details.dataset.groupKey) return;
    // While a filter or search is active every matching section is shown
    // open; do not remember that as the user's choice.
    if (isEventListNarrowed()) {
      if (details.open) fillEventGroup(details);
      return;
    }
    if (details.open) {
      openEventGroups.add(details.dataset.groupKey);
      fillEventGroup(details);
    } else {
      openEventGroups.delete(details.dataset.groupKey);
    }
  }, true);

  // Sections open and close with a short slide. One section is open at a
  // time: opening a section (or a state inside Events By Location) closes the
  // other open one at the same level. Active filters/searches are not affected.
  eventList.addEventListener("click", event => {
    const summary = event.target.closest("details.event-group > summary");
    if (!summary || !eventList.contains(summary)) return;
    event.preventDefault();
    const details = summary.parentElement;
    const opening = !details.open || details.classList.contains("is-closing");

    if (!opening) {
      setEventGroupOpen(details, false);
      return;
    }

    const startTop = summary.getBoundingClientRect().top;
    let closedAbove = false;
    if (!isEventListNarrowed()) {
      [...details.parentElement.children].forEach(other => {
        if (other !== details && other.matches("details.event-group[open]:not(.is-closing)")) {
          if (other.compareDocumentPosition(details) & Node.DOCUMENT_POSITION_FOLLOWING) closedAbove = true;
          setEventGroupOpen(other, false);
        }
      });
    }
    setEventGroupOpen(details, true);

    // A section closing above would pull the clicked header up the page:
    // keep it where it was clicked (below the sticky header) while it shrinks.
    if (closedAbove) holdElementOnScreen(summary, Math.max(startTop, GROUP_HEADER_OFFSET));
  });

  eventList.addEventListener("click", event => {
    const action = event.target.closest("[data-groups-action]");
    if (!action) return;
    const open = action.dataset.groupsAction === "open";
    const anchorTop = action.getBoundingClientRect().top;
    eventList.querySelectorAll("details.event-group").forEach(details => {
      const topLevel = details.classList.contains("level-1");
      if (open) {
        // Sections slide open; the states inside open with them.
        setEventGroupOpen(details, true, { animate: topLevel });
      } else if (topLevel) {
        setEventGroupOpen(details, false);
      } else if (details.open) {
        // States close once their section has finished sliding shut.
        setTimeout(() => setEventGroupOpen(details, false, { animate: false }), GROUP_ANIM_MS);
      }
    });
    holdElementOnScreen(action, anchorTop);
  });
}

/* ---------- Smooth open / close for the event sections ---------- */

const GROUP_ANIM_MS = 320;
const GROUP_HEADER_OFFSET = 100;
const GROUP_EASING = "cubic-bezier(0.4, 0, 0.2, 1)";
const eventGroupAnimations = new WeakMap();

function prefersReducedMotion() {
  return Boolean(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
}

function easeInOut(t) {
  return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
}

function setEventGroupOpen(details, open, { animate = true } = {}) {
  const body = details.querySelector(":scope > .event-group-body");
  const running = eventGroupAnimations.get(details);
  const fromHeight = running && body ? body.getBoundingClientRect().height : null;
  if (running) {
    running.onfinish = null;
    running.oncancel = null;
    running.cancel();
    eventGroupAnimations.delete(details);
  }
  details.classList.remove("is-closing");

  const canAnimate = animate && body && typeof body.animate === "function" && !prefersReducedMotion();

  if (open) {
    const wasOpen = details.open;
    details.open = true;
    fillEventGroup(details);
    if (!canAnimate || (wasOpen && fromHeight === null)) {
      if (body) body.style.overflow = "";
      return;
    }
    const toHeight = body.scrollHeight;
    const start = fromHeight ?? 0;
    body.style.overflow = "hidden";
    const animation = body.animate(
      [
        { height: `${start}px`, opacity: start ? 1 : 0 },
        { height: `${toHeight}px`, opacity: 1 }
      ],
      { duration: GROUP_ANIM_MS, easing: GROUP_EASING }
    );
    eventGroupAnimations.set(details, animation);
    animation.onfinish = () => {
      body.style.overflow = "";
      eventGroupAnimations.delete(details);
    };
    animation.oncancel = () => {
      body.style.overflow = "";
    };
    return;
  }

  if (!details.open) return;
  if (!canAnimate) {
    details.open = false;
    return;
  }
  const start = fromHeight ?? body.getBoundingClientRect().height;
  details.classList.add("is-closing");
  body.style.overflow = "hidden";
  const animation = body.animate(
    [
      { height: `${start}px`, opacity: 1 },
      { height: "0px", opacity: 0 }
    ],
    { duration: GROUP_ANIM_MS, easing: GROUP_EASING, fill: "forwards" }
  );
  eventGroupAnimations.set(details, animation);
  animation.onfinish = () => {
    eventGroupAnimations.delete(details);
    details.classList.remove("is-closing");
    details.open = false;
    animation.cancel();
    body.style.overflow = "";
  };
  animation.oncancel = () => {
    body.style.overflow = "";
  };
}

// While sections above an element grow or shrink, scroll the page frame by
// frame so the element glides to targetTop (px from the top of the window)
// instead of jumping.
function holdElementOnScreen(element, targetTop) {
  if (!element) return;
  const startTop = element.getBoundingClientRect().top;
  const started = performance.now();
  const reduce = prefersReducedMotion();
  const step = now => {
    const progress = reduce ? 1 : Math.min(1, (now - started) / GROUP_ANIM_MS);
    const desired = startTop + (targetTop - startTop) * easeInOut(progress);
    const delta = element.getBoundingClientRect().top - desired;
    if (Math.abs(delta) >= 0.5) {
      window.scrollTo({ top: window.scrollY + delta, behavior: "instant" });
    }
    if (now - started < GROUP_ANIM_MS + 60) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

function buildEventCard({ event, index }, displayIdx) {
  const animateCards = eventGroupsAnimate;
    const status = event.status === "expired" ? "expired" : "upcoming";

    const title = cleanDisplay(event.title) || "Untitled event";
    const pageLocation = getActualPageLocation(event);
    const findingsCount = getAuditFindings(event).length;
    const creditText = cleanDisplay(event.credit);
    const delayMs = Math.min(displayIdx * 35, 350);

    return `
      <article
        class="event-card ${status}${animateCards ? " is-entering" : ""}${animateCards && isNewCard(event) ? " is-arriving" : ""}"
        style="${animateCards ? `animation-delay: ${delayMs}ms;` : ""}"
      >
        <div class="card-top">
          <div>
            <h4>${escapeHtml(title)}</h4>
          </div>

          <div class="event-card-badges">
            ${isNewCard(event) ? `<span class="event-change-tag is-new">New card</span>` : ""}
            ${isEndingSoon(event) ? `<span class="event-change-tag is-soon" title="Ends within ${ENDING_SOON_DAYS} days of this audit">${escapeHtml(describeEndsIn(event.endsInDays))}</span>` : ""}
            ${findingsCount > 0 ? `<span class="event-finding-tag">${findingsCount} Finding${findingsCount > 1 ? "s" : ""}</span>` : ""}
            <span class="status ${status}">
              ${escapeHtml(getStatusLabel(status))}
            </span>
          </div>
        </div>

        <p class="event-description">
          ${escapeHtml(shorten(event.description))}
        </p>

        <div class="event-details">
          <div class="detail">
            <b>Event date</b>
            ${escapeHtml(cleanDisplay(event.date) || "Not available")}
          </div>

          <div class="detail">
            <b>Venue</b>
            ${escapeHtml(cleanDisplay(event.venue) || "Not available")}
          </div>

          ${creditText ? `
            <div class="detail">
              <b>CE credit</b>
              ${escapeHtml(creditText)}
            </div>
          ` : ""}
        </div>

        ${hasLinkIssue(event) ? `
          <div class="card-link-issue" role="note">
            <div>
              <strong>Link issue:</strong> ${escapeHtml(describeLinkIssue(event))}
              ${getSafeUrl(event.registrationUrl) ? `<span class="card-link-url">${escapeHtml(shorten(event.registrationUrl, 90))}</span>` : ""}
            </div>
            ${getSafeUrl(event.registrationUrl) ? `<a class="card-link-open" href="${escapeHtml(getSafeUrl(event.registrationUrl))}" target="_blank" rel="noopener noreferrer">Open link ↗</a>` : ""}
          </div>
        ` : event.registrationLinkNote ? `
          <div class="card-link-note" role="note">
            Registration link not checked automatically: the site blocks automated visitors. Open it in a browser to confirm.
          </div>
        ` : ""}

        <div class="event-card-footer">
          <span class="event-card-location">
            ${escapeHtml(pageLocation ? `Page location: ${pageLocation}` : "")}
          </span>

          <button
            type="button"
            class="event-view-details"
            data-event-index="${index}"
          >
            View Details <span aria-hidden="true">→</span>
          </button>
        </div>
      </article>
    `;
}

/* Link issues tab: one line per broken link, with the reason */

function renderLinkIssueSummary(show) {
  let box = document.getElementById("linkIssueSummary");

  if (!show) {
    box?.remove();
    return;
  }

  if (!box) {
    box = document.createElement("div");
    box.id = "linkIssueSummary";
    box.className = "link-issue-summary";
    eventList.parentElement.insertBefore(box, eventList);
  }

  const groups = new Map();
  latestResults.filter(hasLinkIssue).forEach(event => {
    const url = cleanDisplay(event.registrationUrl);
    const key = url || "(no link)";
    if (!groups.has(key)) {
      groups.set(key, { url, reason: describeLinkIssue(event), titles: new Set() });
    }
    groups.get(key).titles.add(cleanDisplay(event.title) || "Untitled event");
  });

  const notChecked = latestResults.filter(event => event.registrationLinkNote).length;
  const notCheckedText = notChecked
    ? `<p class="link-issue-summary-note">${notChecked} other card${notChecked === 1 ? "" : "s"} could not be checked automatically because the website blocks automated visitors. These are not counted as issues.</p>`
    : "";

  if (!groups.size) {
    box.innerHTML = `
      <h4>No broken registration links</h4>
      <p class="muted">Every registration link that could be checked opened correctly.</p>
      ${notCheckedText}
    `;
    return;
  }

  const cardCount = latestResults.filter(hasLinkIssue).length;
  box.innerHTML = `
    <h4>${groups.size} broken registration link${groups.size === 1 ? "" : "s"} on ${cardCount} event card${cardCount === 1 ? "" : "s"}</h4>
    <ul>
      ${[...groups.values()].map(group => {
        const safeUrl = getSafeUrl(group.url);
        const titles = [...group.titles];
        return `
          <li>
            <p class="link-issue-reason">${escapeHtml(group.reason)}</p>
            ${safeUrl
              ? `<a href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(shorten(group.url, 110))} ↗</a>`
              : `<span class="muted">No link on the card</span>`}
            <p class="link-issue-events">Used by: ${escapeHtml(titles.slice(0, 4).join("; "))}${titles.length > 4 ? ` and ${titles.length - 4} more` : ""}</p>
          </li>
        `;
      }).join("")}
    </ul>
    ${notCheckedText}
  `;
}

/* Event details button handling */

if (eventList) {
  eventList.addEventListener("click", event => {
    const button = event.target.closest("[data-event-index]");

    if (!button) return;

    const index = Number(button.dataset.eventIndex);

    if (!Number.isInteger(index) || !latestResults[index]) return;

    openEventDetails(latestResults[index]);
  });
}

/* Completion banner inside scan-panel */

function clearAuditCompletionBanner() {
  document
    .querySelectorAll(".audit-complete-banner")
    .forEach(banner => banner.remove());
}

function renderAuditCompletionBanner(data) {
  const scanPanel = document.querySelector(".scan-panel");
  if (!scanPanel) return;

  clearAuditCompletionBanner();

  const total = data.total ?? latestResults.length;
  const expired = data.expired ?? latestResults.filter(item => item.status === "expired").length;
  const upcoming = data.upcoming ?? latestResults.filter(item => item.status !== "expired").length;

  const banner = document.createElement("div");
  banner.className = "audit-complete-banner";
  banner.setAttribute("role", "status");
  banner.setAttribute("aria-live", "polite");

  banner.innerHTML = `
    <div class="audit-complete-banner-left">
      <span class="audit-complete-badge" aria-hidden="true">✓</span>
      <div>
        <p class="audit-complete-title">Audit Complete</p>
        <p class="audit-complete-sub">
          Reviewed ${total} event listing(s) · Finished ${formatDate(data.scannedAt)}
        </p>
      </div>
    </div>
    <div class="audit-complete-pills">
      <span class="audit-complete-pill is-expired">${expired} Expired</span>
      <span class="audit-complete-pill is-upcoming">${upcoming} Upcoming</span>
    </div>
  `;

  scanPanel.appendChild(banner);
}

/* CSV and Excel export: the server builds the file, so the download is
   identical to the report attached to the scheduled email. */

function getExportTimezone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "";
  } catch {
    return "";
  }
}

function getDownloadName(response, fallback) {
  const header = response.headers.get("X-Report-Filename") || "";
  if (header) return header;
  const disposition = response.headers.get("Content-Disposition") || "";
  const match = disposition.match(/filename="?([^";]+)"?/i);
  return match ? match[1] : fallback;
}

let exportDoneTimer = null;

async function exportResults() {
  if (!latestResults.length) {
    if (scanMessage) {
      scanMessage.textContent = "There are no event records to export.";
      scanMessage.className = "scan-message error";
    }
    return;
  }

  const format = normalizeReportFormatValue(
    exportFormat ? exportFormat.value : "xlsx-tabs",
    "xlsx-tabs"
  );
  const tz = getExportTimezone();
  const runId = currentAuditData?.runId;
  const originalLabel = exportButton ? exportButton.innerHTML : "";

  let exportSucceeded = false;
  clearTimeout(exportDoneTimer);
  if (exportButton) {
    exportButton.disabled = true;
    exportButton.classList.remove("is-done");
    exportButton.classList.add("is-exporting");
    exportButton.innerHTML = `<span class="export-spinner" aria-hidden="true"></span>Preparing…`;
  }

  try {
    const response = runId
      ? await fetch(`/api/history/${encodeURIComponent(runId)}/export?format=${encodeURIComponent(format)}&tz=${encodeURIComponent(tz)}`)
      : await fetch("/api/export", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ format, tz, results: { ...(currentAuditData || {}), events: latestResults } })
        });

    if (!response.ok) {
      let message = "Unable to export the audit results.";
      try {
        message = (await response.json()).error || message;
      } catch {}
      throw new Error(message);
    }

    const blob = await response.blob();
    const fallbackName = `event-audit-${new Date().toISOString().slice(0, 10)}.${format === "csv" ? "csv" : "xlsx"}`;
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = getDownloadName(response, fallbackName);
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast(`Report downloaded: ${link.download}`);
    exportSucceeded = true;
  } catch (error) {
    if (scanMessage) {
      scanMessage.textContent = error.message || "Unable to export the audit results.";
      scanMessage.className = "scan-message error";
    }
    showToast(error.message || "Unable to export the audit results.", { type: "error", sticky: true });
  } finally {
    if (exportButton) {
      exportButton.classList.remove("is-exporting");
      if (exportSucceeded) {
        // Show a tick for a moment, then go back to the normal label.
        exportButton.classList.add("is-done");
        exportButton.innerHTML = `<span class="export-tick" aria-hidden="true">✓</span>Downloaded`;
        exportDoneTimer = setTimeout(() => {
          exportButton.classList.remove("is-done");
          exportButton.innerHTML = originalLabel;
          exportButton.disabled = false;
        }, 1800);
      } else {
        exportButton.disabled = false;
        exportButton.innerHTML = originalLabel;
      }
    }
  }
}

/* Dashboard counts */

function updateDashboardCounts(data, fallbackUrl = "") {
  const totalEl = document.getElementById("totalCount");
  const expiredEl = document.getElementById("expiredCount");
  const upcomingEl = document.getElementById("upcomingCount");
  const reviewEl = document.getElementById("reviewCount");
  const scanMetaEl = document.getElementById("scanMeta");

  const totalValue = data.total ?? latestResults.length;
  const expiredValue =
    data.expired ??
    latestResults.filter(item => item.status === "expired").length;
  const upcomingValue =
    data.upcoming ??
    latestResults.filter(item => item.status !== "expired").length;

  animateCounterValue(totalEl, totalValue);
  animateCounterValue(expiredEl, expiredValue);
  animateCounterValue(upcomingEl, upcomingValue);

  const newCardEl = document.getElementById("newCardCount");
  if (newCardEl) {
    animateCounterValue(newCardEl, latestResults.filter(isNewCard).length);
  }

  if (reviewEl) {
    const reviewCard = reviewEl.closest(".stat-card, .metric-card, [data-stat='review']");
    if (reviewCard) {
      reviewCard.style.display = "none";
    }
  }

  if (scanMetaEl) {
    scanMetaEl.textContent =
      `Scanned ${formatDate(data.scannedAt)} · ${data.pageUrl || fallbackUrl}`;
  }
}

/* Block left-side manual audit ONLY while a scheduled audit is actively running */

function setScheduleActiveState(active) {
  scheduleIsActive = Boolean(active);
}

// A manual click that arrived just as a scheduled audit started is kept here
// and started automatically when the scheduled audit finishes.
let queuedManualScan = false;
const QUEUED_SCAN_MESSAGE =
  "A scheduled audit is running. Your audit will start automatically when it finishes.";

function queueManualScan() {
  queuedManualScan = true;
  if (scanMessage) {
    scanMessage.textContent = QUEUED_SCAN_MESSAGE;
    scanMessage.className = "scan-message";
  }
}

function setScheduledScanRunning(running) {
  const wasRunning = scheduledScanRunning;
  scheduledScanRunning = Boolean(running);
  syncManualScanLock();
  if (wasRunning && !scheduledScanRunning && queuedManualScan) {
    queuedManualScan = false;
    if (!manualScanInProgress) setTimeout(() => scanButton?.click(), 300);
  }
}

function clearModernEmailStatusCard() {
  const schedulePanel = scheduleMessage?.parentElement;
  if (!schedulePanel) return;
  schedulePanel.querySelectorAll(".modern-email-toast").forEach(el => el.remove());
  lastRenderedRunKey = "";
}

function renderModernEmailStatusCard(latest) {
  const schedulePanel = scheduleMessage?.parentElement;
  if (!schedulePanel || !latest) return;

  const runKey = `${latest.status}-${latest.completedAt || latest.startedAt || ""}`;
  if (runKey === lastRenderedRunKey) return;
  lastRenderedRunKey = runKey;

  schedulePanel
    .querySelectorAll(".modern-email-toast:not(.schedule-trigger-warning)")
    .forEach(el => el.remove());

  if (latest.status === "running") {
    const card = document.createElement("div");
    card.className = "modern-email-toast is-running";
    card.setAttribute("role", "status");
    card.innerHTML = `
      <div class="modern-email-toast-icon" aria-hidden="true">⟳</div>
      <div class="modern-email-toast-content">
        <div class="modern-email-toast-title">Scheduled Audit In Progress…</div>
        <div class="modern-email-toast-meta">
          Started ${escapeHtml(formatDate(latest.startedAt))} · The report will be emailed when it finishes (about 1 minute). Manual audits are locked until then.
        </div>
      </div>
    `;
    schedulePanel.appendChild(card);
  } else if (latest.status === "completed" && latest.emailSent) {
    const recipientsText = Array.isArray(latest.recipients) && latest.recipients.length
      ? latest.recipients.join(", ")
      : "configured recipients";
    const totalCount = latest.summary?.total ?? 0;

    const card = document.createElement("div");
    card.className = "modern-email-toast is-success";
    card.setAttribute("role", "status");
    card.innerHTML = `
      <div class="modern-email-toast-icon" aria-hidden="true">✓</div>
      <div class="modern-email-toast-content">
        <div class="modern-email-toast-title">Audit Done · Report Sent on Email Successfully</div>
        <div class="modern-email-toast-meta">
          Scanned ${escapeHtml(String(totalCount))} card(s) · Sent to ${escapeHtml(recipientsText)} · ${escapeHtml(formatDate(latest.completedAt))}
        </div>
      </div>
    `;
    addViewReportButton(card, latest);
    schedulePanel.appendChild(card);
  } else if (latest.status === "failed") {
    const card = document.createElement("div");
    card.className = "modern-email-toast is-error";
    card.setAttribute("role", "alert");
    card.innerHTML = `
      <div class="modern-email-toast-icon" aria-hidden="true">!</div>
      <div class="modern-email-toast-content">
        <div class="modern-email-toast-title">${latest.summary ? "Audit Done · Report Email Not Sent" : "Scheduled Audit Failed"}</div>
        <div class="modern-email-toast-meta">${escapeHtml(latest.error || "Could not complete audit or send email.")}${latest.summary ? " The audit finished and its report was saved: use View Report." : ""}</div>
      </div>
    `;
    addViewReportButton(card, latest);
    schedulePanel.appendChild(card);
  }
}

/* "View Report": show the latest scheduled audit in the results dashboard */

function addViewReportButton(card, latest) {
  if (!latest?.resultsAvailable) return;
  const content = card.querySelector(".modern-email-toast-content");
  if (!content) return;

  const button = document.createElement("button");
  button.type = "button";
  button.className = "schedule-view-report";
  button.textContent = "View Report";
  button.addEventListener("click", () => viewScheduledReport(button, latest));
  content.appendChild(button);
}

async function viewScheduledReport(button, latest) {
  const content = button.parentElement;
  content?.querySelector(".schedule-view-report-error")?.remove();
  button.disabled = true;
  button.textContent = "Loading…";

  try {
    const runId = latest?.summary?.runId;
    if (runId) {
      await openAuditRun(runId);
    } else {
      // Runs saved before audit history existed.
      const response = await fetch("/api/schedule/latest/results", { cache: "no-store" });
      const data = await readJsonResponse(response);
      if (!response.ok) {
        throw new Error(data.error || "The scheduled audit results could not be loaded.");
      }
      showAuditResults({ ...data, kind: "scheduled" }, { scroll: true });
    }
  } catch (error) {
    const message = document.createElement("div");
    message.className = "schedule-view-report-error";
    message.textContent = error.message || "The scheduled audit results could not be loaded.";
    content?.appendChild(message);
  } finally {
    button.disabled = false;
    button.textContent = "View Report";
  }
}

/* Show any audit (manual, scheduled or from history) in the results dashboard */

function describeAuditSource(data) {
  const kind = data.kind === "scheduled" ? "Scheduled audit" : "Manual audit";
  return data.runId ? `${kind} #${data.runId}` : kind;
}

function showAuditResults(data, { scroll = false, animate = true } = {}) {
  currentAuditData = data;
  latestResults = Array.isArray(data.events) ? data.events : [];
  activeChangeTag = null;
  linkIssuesOnly = false;
  if (statusFilter) statusFilter.value = "all";

  clearAuditCompletionBanner();
  updateDashboardCounts(data, data.pageUrl);

  const scanMetaEl = document.getElementById("scanMeta");
  if (scanMetaEl) {
    scanMetaEl.textContent =
      `${describeAuditSource(data)} · Scanned ${formatDate(data.scannedAt)} · ${data.pageUrl || ""}`;
  }

  renderChangesPanel(data.changes);

  if (resultsSection) {
    resultsSection.hidden = false;
    if (animate) {
      resultsSection.classList.remove("is-revealing");
      void resultsSection.offsetWidth;
      resultsSection.classList.add("is-revealing");
    }
  }

  renderEvents(animate);

  if (scroll) {
    resultsSection?.scrollIntoView({ behavior: "smooth", block: "start" });
  }
}

async function openAuditRun(runId, options = { scroll: true }) {
  const showingResults = Boolean(resultsSection && !resultsSection.hidden && eventList);
  if (showingResults) {
    eventList.classList.remove("is-grouped");
    eventList.setAttribute("aria-busy", "true");
    eventList.innerHTML = skeletonCardsHtml(3);
  }
  try {
    const response = await fetch(`/api/history/${encodeURIComponent(runId)}`, { cache: "no-store" });
    const data = await readJsonResponse(response);
    if (!response.ok) {
      throw new Error(data.error || "This audit could not be loaded.");
    }
    eventList?.removeAttribute("aria-busy");
    showAuditResults(data, options);
    return data;
  } catch (error) {
    if (showingResults) {
      eventList.removeAttribute("aria-busy");
      renderEvents(false); // put back the audit that was showing
    }
    throw error;
  }
}

/* Loading placeholders: grey shapes with a soft shimmer, shown while
   the first data arrives so the page does not sit blank. */

function skeletonLines(widths) {
  return widths.map(w => `<span class="skeleton-line" style="width:${w}%"></span>`).join("");
}

function skeletonCardsHtml(count) {
  return `<div class="skeleton-cards" aria-hidden="true">${Array.from({ length: count }, () => `
    <div class="skeleton-card">
      ${skeletonLines([55, 90, 75])}
      <div class="skeleton-row">${skeletonLines([28, 28, 28])}</div>
    </div>`).join("")}</div>
    <span class="visually-hidden">Loading the audit…</span>`;
}

function showLoadingPlaceholders() {
  const card = document.getElementById("lastAuditCard");
  if (card && card.hidden) {
    card.hidden = false;
    card.classList.add("is-skeleton");
    card.setAttribute("aria-busy", "true");
    card.innerHTML = `<div aria-hidden="true">${skeletonLines([35, 70])}<div class="skeleton-row">${skeletonLines([22, 22, 22, 22])}</div></div>`;
  }

  const section = document.getElementById("historySection");
  const list = document.getElementById("historyList");
  if (section && list && !list.childElementCount) {
    section.hidden = false;
    list.innerHTML = `<div class="skeleton-history" aria-hidden="true">${Array.from({ length: 4 }, () => `
      <div class="skeleton-history-row">${skeletonLines([18, 10, 8, 8, 30, 8])}</div>`).join("")}</div>`;
  }
}

/* Short date helper + page-check warning */

function formatShortDate(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit"
  });
}

// Only used to warn when far fewer cards than usual were found (the page
// may not have loaded fully). Comparison details are not shown.
function renderChangesPanel(changes) {
  const panel = document.getElementById("changesPanel");
  if (!panel) return;

  if (!changes?.warning) {
    panel.hidden = true;
    panel.innerHTML = "";
    return;
  }

  panel.hidden = false;
  panel.innerHTML = `
    <p class="changes-warning"><strong>Check the page:</strong> ${escapeHtml(changes.warning)}</p>
  `;
}

function syncChangeChips() {
  syncNewStatCard();
  syncSoonStatHint();
}

/* Audit history */

function countRunNewCards(run) {
  const changes = run?.changes;
  if (!changes || changes.firstAudit) return 0;
  return changes.counts?.newEvents ?? (Array.isArray(changes.newCards) ? changes.newCards.length : 0);
}

function summarizeRunNewCards(run) {
  const count = countRunNewCards(run);
  return count ? `${count} new card${count === 1 ? "" : "s"}` : "No new cards";
}

function renderHistory(data) {
  const section = document.getElementById("historySection");
  const list = document.getElementById("historyList");
  if (!section || !list) return;

  if (!data?.available) {
    section.hidden = true;
    return;
  }

  section.hidden = false;
  const intro = document.getElementById("historyIntro");
  if (intro && data.limit) {
    intro.textContent =
      `The latest ${data.limit} manual and scheduled audits, newest first. Open any audit to see its full report.`;
  }

  lastHistoryData = data;
  const allRuns = Array.isArray(data.runs) ? data.runs : [];
  const runs = historyShowAll ? allRuns : allRuns.slice(0, HISTORY_INITIAL_COUNT);
  const hiddenCount = allRuns.length - runs.length;
  if (!allRuns.length) {
    list.innerHTML = `<div class="empty-state">No audits yet. Run an audit and it will appear here.</div>`;
    return;
  }

  list.innerHTML = `
    <div class="history-row history-row-head" aria-hidden="true">
      <span>Audit</span>
      <span>Type</span>
      <span>Events</span>
      <span>Expired</span>
      <span>New cards</span>
      <span></span>
    </div>
    ${runs.map(run => `
      <div class="history-row${run.changes?.warning ? " has-warning" : ""}">
        <span class="history-when">
          <strong>${escapeHtml(formatShortDate(run.scannedAt || run.createdAt))}</strong>
          <small>#${run.id}</small>
        </span>
        <span><span class="history-kind is-${run.kind === "scheduled" ? "scheduled" : "manual"}">${run.kind === "scheduled" ? "Scheduled" : "Manual"}</span></span>
        <span class="history-num" data-label="Events">${run.total}</span>
        <span class="history-num${run.expired > 0 ? " is-bad" : ""}" data-label="Expired">${run.expired}</span>
        <span class="history-changes${countRunNewCards(run) ? " has-new" : ""}" data-label="New cards">${escapeHtml(summarizeRunNewCards(run))}${run.changes?.warning ? ` <span class="history-warning" title="${escapeHtml(run.changes.warning)}">Check page</span>` : ""}</span>
        <span class="history-action">
          <button type="button" class="secondary-button history-open" data-run-id="${run.id}">View</button>
        </span>
      </div>
    `).join("")}
  `;

  // "View more" / "Show less" under the list
  document.getElementById("historyMoreButton")?.remove();
  if (allRuns.length > HISTORY_INITIAL_COUNT) {
    const more = document.createElement("button");
    more.type = "button";
    more.id = "historyMoreButton";
    more.className = "secondary-button history-more";
    more.textContent = historyShowAll
      ? "Show less"
      : `View more (${hiddenCount} older audit${hiddenCount === 1 ? "" : "s"})`;
    more.addEventListener("click", () => toggleHistoryRows(list));
    list.insertAdjacentElement("afterend", more);
  }
}

// "View more" / "Show less": the list grows or shrinks smoothly and the older
// audits fade in one after another.
let historyAnimating = false;

function toggleHistoryRows(list) {
  if (historyAnimating) return;
  const reduce = prefersReducedMotion() || typeof list.animate !== "function";
  const fromHeight = list.getBoundingClientRect().height;

  if (!historyShowAll) {
    historyShowAll = true;
    renderHistory(lastHistoryData);
    if (reduce) return;
    const toHeight = list.getBoundingClientRect().height;
    historyAnimating = true;
    list.style.overflow = "hidden";
    const grow = list.animate(
      [{ height: `${fromHeight}px` }, { height: `${toHeight}px` }],
      { duration: 380, easing: GROUP_EASING }
    );
    const rows = [...list.querySelectorAll(".history-row:not(.history-row-head)")].slice(HISTORY_INITIAL_COUNT);
    rows.forEach((row, i) => {
      row.animate(
        [{ opacity: 0, transform: "translateY(-6px)" }, { opacity: 1, transform: "none" }],
        { duration: 260, delay: Math.min(i, 10) * 45, easing: "ease-out", fill: "backwards" }
      );
    });
    grow.onfinish = grow.oncancel = () => {
      list.style.overflow = "";
      historyAnimating = false;
    };
    return;
  }

  const section = document.getElementById("historySection");
  const finish = () => {
    historyShowAll = false;
    renderHistory(lastHistoryData);
    historyAnimating = false;
    list.style.overflow = "";
    if (section && section.getBoundingClientRect().top < 0) {
      section.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  };
  if (reduce) {
    finish();
    return;
  }
  historyAnimating = true;
  list.scrollTo({ top: 0, behavior: "smooth" });
  const rows = [...list.querySelectorAll(".history-row:not(.history-row-head)")];
  const keep = rows.slice(0, HISTORY_INITIAL_COUNT);
  const head = list.querySelector(".history-row-head");
  const toHeight = [head, ...keep].reduce((sum, row) => sum + (row ? row.getBoundingClientRect().height : 0), 0)
    + (parseFloat(getComputedStyle(list).borderTopWidth) || 0) + (parseFloat(getComputedStyle(list).borderBottomWidth) || 0);
  rows.slice(HISTORY_INITIAL_COUNT).forEach(row => {
    row.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 200, easing: "ease-in", fill: "forwards" });
  });
  list.style.overflow = "hidden";
  const shrink = list.animate(
    [{ height: `${fromHeight}px` }, { height: `${Math.min(fromHeight, toHeight)}px` }],
    { duration: 360, easing: GROUP_EASING, fill: "forwards" }
  );
  shrink.onfinish = () => {
    finish();
    shrink.cancel();
  };
  shrink.oncancel = () => {
    if (historyAnimating) finish();
  };
}

function renderLastAuditCard(runs) {
  const card = document.getElementById("lastAuditCard");
  if (!card) return;
  card.classList.remove("is-skeleton");
  card.removeAttribute("aria-busy");

  const last = Array.isArray(runs) ? runs[0] : null;
  if (!last) {
    card.hidden = true;
    return;
  }

  const changes = last.changes;
  const newCards = Array.isArray(changes?.newCards) ? changes.newCards : [];
  const newCount = countRunNewCards(last);
  const shownNew = newCards.slice(0, 3);
  const moreNew = (newCount || 0) - shownNew.length;

  const newCardsHtml = newCount
      ? `
        <div class="last-audit-new">
          <p class="last-audit-new-title">New cards found</p>
          <ul>
            ${shownNew.map(item => `
              <li>
                <strong>${escapeHtml(cleanDisplay(item.title) || "Untitled event")}</strong>
                <span>${escapeHtml(normalizeDisplayLocation(item.pageLocation))}</span>
              </li>
            `).join("")}
          </ul>
          ${moreNew > 0 ? `<p class="last-audit-more">+ ${moreNew} more in the report</p>` : ""}
        </div>`
      : `<p class="last-audit-note">No new cards found in this audit.</p>`;

  card.hidden = false;
  card.innerHTML = `
    <div class="last-audit-head">
      <div>
        <p class="last-audit-label">Latest audit</p>
        <p class="last-audit-when">${escapeHtml(formatShortDate(last.scannedAt || last.createdAt))} · ${last.kind === "scheduled" ? "Scheduled" : "Manual"}</p>
      </div>
      <button type="button" class="secondary-button history-open" data-run-id="${last.id}">View report</button>
    </div>
    <div class="last-audit-stats">
      <span><strong>${last.total}</strong> events</span>
      <span class="${last.expired > 0 ? "is-bad" : ""}"><strong>${last.expired}</strong> expired</span>
      <span class="is-new"><strong>${newCount}</strong> new card${newCount === 1 ? "" : "s"}</span>
      ${last.endingSoon > 0 ? `<span class="is-soon"><strong>${last.endingSoon}</strong> ending soon</span>` : ""}
    </div>
    ${newCardsHtml}
  `;
}

async function loadHistory() {
  try {
    const response = await fetch("/api/history", { cache: "no-store" });
    const data = await readJsonResponse(response);
    if (!response.ok) throw new Error(data.error || "Audit history could not be loaded.");
    auditHistoryRuns = Array.isArray(data.runs) ? data.runs : [];
    renderHistory(data);
    renderLastAuditCard(auditHistoryRuns);
  } catch (error) {
    const lastCard = document.getElementById("lastAuditCard");
    if (lastCard?.classList.contains("is-skeleton")) renderLastAuditCard([]);
    const list = document.getElementById("historyList");
    const section = document.getElementById("historySection");
    if (list && section && !section.hidden) {
      list.innerHTML = `<div class="empty-state">${escapeHtml(error.message || "Audit history could not be loaded.")}</div>`;
    }
  }
}

document.addEventListener("click", async event => {
  const button = event.target.closest(".history-open[data-run-id]");
  if (!button) return;

  const label = button.textContent;
  button.disabled = true;
  button.textContent = "Loading…";
  try {
    const run = await openAuditRun(button.dataset.runId);
    const when = formatShortDate(run?.scannedAt);
    showToast(`Showing audit #${button.dataset.runId}${when ? ` (${when})` : ""}`, { type: "info" });
  } catch (error) {
    showToast(error.message || "This audit could not be loaded.", { type: "error", sticky: true });
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
});

document.getElementById("historyRefreshButton")?.addEventListener("click", async event => {
  const button = event.currentTarget;
  button.disabled = true;
  button.textContent = "Refreshing…";
  await loadHistory();
  button.disabled = false;
  button.textContent = "Refresh";
});

async function pollLatestScheduledScan() {
  try {
    const res = await fetch("/api/schedule/latest");
    if (!res.ok) return;
    const data = await res.json();

    const isRunning = Boolean(data.running || data.latest?.status === "running");
    setScheduledScanRunning(isRunning);

    if (data.latest) {
      renderModernEmailStatusCard(data.latest);

      // A scheduled audit just finished: show it in the history.
      const finishedKey = data.latest.status !== "running"
        ? `${data.latest.status}-${data.latest.completedAt || ""}`
        : "";
      if (finishedKey && lastSeenScheduledRunKey && finishedKey !== lastSeenScheduledRunKey) {
        loadHistory();
      }
      if (finishedKey) lastSeenScheduledRunKey = finishedKey;
    }

    renderTriggerWarning(data);
  } catch {
    // Ignore transient polling errors
  }
}

// If no trigger has called the server recently, scheduled audits cannot
// start on Vercel. Say so on screen instead of failing silently.
const TRIGGER_STALE_MINUTES = 10;

function renderTriggerWarning(data) {
  const schedulePanel = scheduleMessage?.parentElement;
  if (!schedulePanel) return;

  const lastCheckAt = data?.lastTriggerCheck?.at ? Date.parse(data.lastTriggerCheck.at) : NaN;
  const minutesSince = Number.isFinite(lastCheckAt) ? (Date.now() - lastCheckAt) / 60000 : Infinity;
  const showWarning = Boolean(
    data?.triggerRequired && scheduleIsActive && minutesSince > TRIGGER_STALE_MINUTES
  );

  let warning = schedulePanel.querySelector(".schedule-trigger-warning");

  if (!showWarning) {
    warning?.remove();
    return;
  }

  const lastText = Number.isFinite(lastCheckAt)
    ? `Last check: ${formatDate(new Date(lastCheckAt).toISOString())}.`
    : "The scheduler trigger has never checked in.";

  if (!warning) {
    warning = document.createElement("div");
    warning.className = "modern-email-toast schedule-trigger-warning";
    warning.setAttribute("role", "alert");
    schedulePanel.appendChild(warning);
  }

  warning.innerHTML = `
    <div class="modern-email-toast-icon" aria-hidden="true">!</div>
    <div class="modern-email-toast-content">
      <div class="modern-email-toast-title">Scheduled audits are not being triggered</div>
      <div class="modern-email-toast-meta">
        ${escapeHtml(lastText)} The schedule is saved, but the scheduler trigger (Supabase pg_cron job &quot;event-audit-trigger&quot;) has not called the app in the last ${TRIGGER_STALE_MINUTES} minutes, so it will not run.
      </div>
    </div>
  `;
}

/* Manual scan (left panel) */

scanButton?.addEventListener("click", async () => {
  if (scheduledScanRunning || manualScanInProgress) {
    syncManualScanLock();
    return;
  }

  const url = pageUrlInput ? pageUrlInput.value.trim() : "";

  if (!url) {
    if (scanMessage) {
      scanMessage.textContent =
        "Please enter the Events page URL.";

      scanMessage.className = "scan-message error";
    }
    return;
  }

  // The periodic poll can be up to a few seconds old: ask the server now
  // whether a scheduled audit has just started before starting a manual one.
  scanButton.disabled = true;
  await pollLatestScheduledScan();
  if (scheduledScanRunning) {
    queueManualScan();
    return;
  }

  manualScanInProgress = true;
  scanButton.disabled = true;
  scanButton.textContent = "Scanning…";
  if (pageUrlInput) pageUrlInput.disabled = true;
  clearAuditCompletionBanner();
  setScanningUiState(true);

  if (scanMessage) {
    scanMessage.className = "scan-message";
    scanMessage.textContent =
      "Opening the page and checking its event cards. This may take a little time.";
  }

  try {
    const response = await fetch("/api/scan", {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ url })
    });

    const data = await readJsonResponse(response);

    if (response.status === 409) {
      // The server says a scheduled audit is running: lock the button now.
      scheduledScanRunning = true;
      queueManualScan();
      return;
    }

    if (!response.ok) {
      throw new Error(data.error || "The scan failed.");
    }

    showAuditResults({ ...data, kind: data.kind || "manual" });
    loadHistory();
    showToast(`Audit complete: ${data.total ?? (data.events || []).length} events checked`);

    if (scanMessage) {
      scanMessage.textContent = "";
      scanMessage.className = "scan-message";
    }

    renderAuditCompletionBanner(data);
  } catch (error) {
    if (scanMessage) {
      scanMessage.textContent =
        error.message || "Something went wrong while scanning.";

      scanMessage.className = "scan-message error";
    }
  } finally {
    setScanningUiState(false);
    manualScanInProgress = false;
    // Re-applies the lock if a scheduled audit started meanwhile,
    // otherwise restores the normal "Run Event Audit" button.
    syncManualScanLock();
  }
});

/* "Ending soon": upcoming events that end within 7 days of the audit.
   Worked out on the server (event.endingSoon / event.endsInDays). */

const ENDING_SOON_DAYS = 7;

function isEndingSoon(event) {
  return Boolean(event && event.endingSoon && event.status !== "expired");
}

function describeEndsIn(days) {
  const n = Number(days) || 1;
  return n <= 1 ? "Ends within a day" : `Ends in ${n} days`;
}

// Line under "Upcoming Events": how many end soon; click to list them.
function syncSoonStatHint() {
  const card = document.querySelector(".stat-card.upcoming-stat");
  if (!card) return;
  const count = latestResults.filter(isEndingSoon).length;
  const active = !activeChangeTag && !linkIssuesOnly && statusFilter && statusFilter.value === "ending-soon";

  let hint = card.querySelector(".soon-hint");
  if (!hint) {
    hint = document.createElement("button");
    hint.type = "button";
    hint.className = "soon-hint";
    hint.addEventListener("click", () => {
      if (!statusFilter || !latestResults.some(isEndingSoon)) return;
      const showing = statusFilter.value === "ending-soon" && !activeChangeTag && !linkIssuesOnly;
      statusFilter.value = showing ? "all" : "ending-soon";
      activeChangeTag = null;
      linkIssuesOnly = false;
      renderEvents(false);
      if (!showing) document.querySelector(".filter-row")?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
    card.appendChild(hint);
  }
  hint.disabled = count === 0;
  hint.classList.toggle("has-soon", count > 0);
  hint.setAttribute("aria-pressed", String(Boolean(active)));
  if (count > 0 && !active) {
    const changed = hint.dataset.count !== String(count) || !hint.querySelector(".soon-num");
    if (changed) {
      hint.innerHTML = `<span class="soon-num">${count}</span> ending within ${ENDING_SOON_DAYS} days →`;
      animateCounterValue(hint.querySelector(".soon-num"), count);
    }
  } else {
    hint.textContent = count > 0 ? "Show all events ✕" : `None ending in the next ${ENDING_SOON_DAYS} days`;
  }
  hint.dataset.count = active ? "" : String(count);
}

/* "New Cards Found" stat card: click to list only the new cards */

function syncNewStatCard() {
  const card = document.querySelector(".stat-card.new-stat");
  if (!card) return;
  const count = latestResults.filter(isNewCard).length;
  const active = activeChangeTag === "new";

  card.classList.toggle("is-clickable", count > 0);
  card.classList.toggle("is-active", active);

  let hint = card.querySelector(".stat-hint");
  if (!hint) {
    hint = document.createElement("em");
    hint.className = "stat-hint";
    card.appendChild(hint);
  }
  hint.textContent = count > 0
    ? (active ? "Show all events ✕" : "View new cards and where they are →")
    : "No new cards found";

  if (count > 0) {
    card.setAttribute("role", "button");
    card.setAttribute("tabindex", "0");
    card.setAttribute("aria-pressed", String(active));
  } else {
    card.removeAttribute("role");
    card.removeAttribute("tabindex");
    card.removeAttribute("aria-pressed");
  }
}

function toggleNewCardsOnly() {
  if (!latestResults.some(event => getChangeTags(event).includes("new"))) return;
  activeChangeTag = activeChangeTag === "new" ? null : "new";
  linkIssuesOnly = false;
  if (statusFilter) statusFilter.value = "all";
  renderEvents(false);
  syncChangeChips();
  if (activeChangeTag) {
    document.querySelector(".filter-row")?.scrollIntoView({ behavior: "smooth", block: "start" });
  }
}

(function setupNewStatCard() {
  const card = document.querySelector(".stat-card.new-stat");
  if (!card) return;
  card.addEventListener("click", toggleNewCardsOnly);
  card.addEventListener("keydown", event => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      toggleNewCardsOnly();
    }
  });
})();

/* Broken registration links: a small alert, shown only when there are any */

function syncLinkIssueAlert() {
  const count = latestResults.filter(hasLinkIssue).length;
  let alert = document.getElementById("linkIssueAlert");

  if (!count) {
    linkIssuesOnly = false;
    alert?.remove();
    return;
  }

  if (!alert) {
    alert = document.createElement("div");
    alert.id = "linkIssueAlert";
    alert.className = "link-issue-alert";
    alert.setAttribute("role", "status");
    const filterRow = document.querySelector(".results-section .filter-row");
    filterRow?.parentElement?.insertBefore(alert, filterRow);
    alert.addEventListener("click", event => {
      if (event.target.closest("[data-link-issues-toggle]")) toggleLinkIssuesOnly();
    });
  }

  alert.innerHTML = `
    <span class="link-issue-alert-icon" aria-hidden="true">!</span>
    <span class="link-issue-alert-text">
      <strong>${count} broken registration link${count === 1 ? "" : "s"}</strong>
      <span>found on the event cards.</span>
    </span>
    <button type="button" class="link-issue-alert-button" data-link-issues-toggle aria-pressed="${linkIssuesOnly}">
      ${linkIssuesOnly ? "Show all events" : "View list"}
    </button>
  `;
}

function toggleLinkIssuesOnly() {
  if (!latestResults.some(hasLinkIssue)) return;
  linkIssuesOnly = !linkIssuesOnly;
  activeChangeTag = null;
  if (statusFilter) statusFilter.value = "all";
  renderEvents(false);
  syncChangeChips();
  if (linkIssuesOnly) {
    document.getElementById("linkIssueSummary")?.scrollIntoView({ behavior: "smooth", block: "start" });
  }
}

statusFilter?.addEventListener("change", () => {
  activeChangeTag = null;
  linkIssuesOnly = false;
  renderEvents(false);
});
exportButton?.addEventListener("click", exportResults);

/* Schedule form (Gmail-style chips) */

function showScheduleMessage(message, isError = false) {
  if (!scheduleMessage) return;

  scheduleMessage.textContent = message;
  scheduleMessage.className = isError
    ? "scan-message error"
    : "scan-message";
}

function updateScheduleFields() {
  if (!scheduleFrequency) return;

  const frequency = scheduleFrequency.value;

  if (scheduleDayOfWeekField) {
    scheduleDayOfWeekField.hidden = frequency !== "weekly";
  }

  if (scheduleDayOfMonthField) {
    scheduleDayOfMonthField.hidden = frequency !== "monthly";
  }
}

function setScheduleStatus(enabled, label) {
  if (!scheduleStatus) return;

  scheduleStatus.textContent = label || (
    enabled ? "Schedule active" : "Not scheduled"
  );

  scheduleStatus.classList.toggle("active", Boolean(enabled));
}

function renderEmailChips() {
  if (!emailChipsContainer) return;

  emailChipsContainer.innerHTML = recipientChips.map((item, idx) => `
    <span class="email-chip ${item.valid ? "" : "is-invalid"}">
      <span>${escapeHtml(item.address)}</span>
      <button
        type="button"
        class="email-chip-remove"
        aria-label="Remove ${escapeHtml(item.address)}"
        data-chip-index="${idx}"
      >×</button>
    </span>
  `).join("");
}

function addEmailsFromText(rawText) {
  const tokens = String(rawText || "")
    .split(/[\s,;]+/)
    .map(t => t.trim())
    .filter(Boolean);

  if (!tokens.length) return;

  const existingSet = new Set(recipientChips.map(c => c.address.toLowerCase()));

  for (const token of tokens) {
    const normalized = token.toLowerCase();
    if (existingSet.has(normalized)) continue;
    existingSet.add(normalized);

    recipientChips.push({
      address: normalized,
      valid: EMAIL_SYNTAX_REGEX.test(normalized)
    });
  }

  renderEmailChips();
}

function setRecipientChipsFromList(emails) {
  const { valid } = parseRecipientEmails(emails);
  recipientChips = valid.map(address => ({ address, valid: true }));
  renderEmailChips();
}

emailChipBox?.addEventListener("click", event => {
  if (event.target.closest(".email-chip-remove")) return;
  scheduleEmail?.focus();
});

emailChipsContainer?.addEventListener("click", event => {
  const removeBtn = event.target.closest("[data-chip-index]");
  if (!removeBtn) return;

  const idx = Number(removeBtn.dataset.chipIndex);
  if (!Number.isInteger(idx) || idx < 0 || idx >= recipientChips.length) return;

  recipientChips.splice(idx, 1);
  renderEmailChips();
  scheduleEmail?.focus();
});

scheduleEmail?.addEventListener("focus", () => {
  emailChipBox?.classList.add("is-focused");
});

scheduleEmail?.addEventListener("blur", () => {
  emailChipBox?.classList.remove("is-focused");
  if (scheduleEmail.value.trim()) {
    addEmailsFromText(scheduleEmail.value);
    scheduleEmail.value = "";
  }
});

scheduleEmail?.addEventListener("keydown", event => {
  if (["Enter", ",", ";"].includes(event.key)) {
    event.preventDefault();
    if (scheduleEmail.value.trim()) {
      addEmailsFromText(scheduleEmail.value);
      scheduleEmail.value = "";
    }
  } else if (
    event.key === "Backspace" &&
    !scheduleEmail.value &&
    recipientChips.length > 0
  ) {
    recipientChips.pop();
    renderEmailChips();
  }
});

scheduleEmail?.addEventListener("paste", event => {
  const pasted = event.clipboardData?.getData("text");
  if (pasted && /[\s,;]/.test(pasted)) {
    event.preventDefault();
    addEmailsFromText(pasted);
    scheduleEmail.value = "";
  }
});

/**
 * Puts every schedule field (and the page URL) back to the default written
 * in index.html and clears the recipient list. Called on every page load so
 * a refresh always starts with a clean form; the saved schedule itself is
 * still shown in the status badge and summary message.
 */
function resetScheduleForm() {
  if (pageUrlInput) {
    pageUrlInput.value = pageUrlInput.defaultValue;
  }

  recipientChips = [];
  renderEmailChips();

  if (scheduleEmail) {
    scheduleEmail.value = "";
  }

  [scheduleFrequency, scheduleDayOfWeek, scheduleDayOfMonth, scheduleTimezone, scheduleFormat]
    .forEach(select => {
      if (!select || !select.options.length) return;
      const defaultOption =
        Array.from(select.options).find(option => option.defaultSelected) ||
        select.options[0];
      select.value = defaultOption.value;
    });

  if (scheduleTime) {
    scheduleTime.value = scheduleTime.defaultValue || "09:00";
  }

  updateScheduleFields();
}

async function loadSchedule() {
  try {
    const response = await fetch("/api/schedule");
    const data = await readJsonResponse(response);

    if (!response.ok) {
      throw new Error(data.error || "Unable to load saved schedule.");
    }

    const savedSchedule = data.schedule || null;

    const recipientHint = document.getElementById("recipientHint");
    if (recipientHint) {
      const domains = Array.isArray(data.allowedEmailDomains) ? data.allowedEmailDomains : [];
      recipientHint.textContent = domains.length
        ? `Type an email and press Enter, Tab, or comma to add it. Only addresses at ${domains.map(d => "@" + d).join(", ")} can receive reports.`
        : "Type an email and press Enter, Tab, or comma to add a chip. Click × to remove.";
    }

    // Always start from a clean form after a page load / refresh.
    resetScheduleForm();

    const enabled = Boolean(
      data.enabled ?? (savedSchedule && savedSchedule.enabled)
    );

    setScheduleActiveState(enabled);
    setScheduleStatus(
      enabled,
      enabled ? "Schedule active" : "Not scheduled"
    );
    setScheduledScanRunning(Boolean(data.running));

    if (enabled && savedSchedule) {
      showScheduleMessage(
        `${formatScheduleSummary(savedSchedule)} Reports will be emailed after scheduled scans.${formatNextRun(data.nextRunAt, savedSchedule.timezone)}`
      );
    }

    await pollLatestScheduledScan();
  } catch (error) {
    setScheduleActiveState(false);
    setScheduleStatus(false, "Not scheduled");
    setScheduledScanRunning(false);

    showScheduleMessage(
      error.message || "Unable to load the saved schedule.",
      true
    );
  }
}

function getSchedulePayload() {
  const frequency = scheduleFrequency ? scheduleFrequency.value : "daily";
  const validEmails = recipientChips
    .filter(c => c.valid)
    .map(c => c.address);

  const payload = {
    url: pageUrlInput ? pageUrlInput.value.trim() : "",
    email: validEmails.join(", "),
    emails: validEmails,
    frequency,
    time: scheduleTime ? scheduleTime.value : "09:00",
    timezone: scheduleTimezone ? scheduleTimezone.value : "Asia/Kolkata",
    format: normalizeReportFormatValue(
      scheduleFormat ? scheduleFormat.value : "xlsx-tabs",
      "xlsx-tabs"
    )
  };

  if (frequency === "weekly" && scheduleDayOfWeek) {
    payload.dayOfWeek = Number(scheduleDayOfWeek.value);
  }

  if (frequency === "monthly" && scheduleDayOfMonth) {
    payload.dayOfMonth = Math.min(28, Math.max(1, Number(scheduleDayOfMonth.value) || 1));
  }

  return payload;
}

saveScheduleButton?.addEventListener("click", async () => {
  if (scheduleEmail && scheduleEmail.value.trim()) {
    addEmailsFromText(scheduleEmail.value);
    scheduleEmail.value = "";
  }

  const invalidEmails = recipientChips
    .filter(c => !c.valid)
    .map(c => c.address);

  const payload = getSchedulePayload();

  if (!payload.url) {
    showScheduleMessage(
      "Please enter the Events page URL.",
      true
    );
    pageUrlInput?.focus();
    return;
  }

  if (invalidEmails.length > 0) {
    showScheduleMessage(
      `Invalid email address(es): ${invalidEmails.join(", ")}. Remove or fix the red chip(s).`,
      true
    );
    scheduleEmail?.focus();
    return;
  }

  if (payload.emails.length === 0) {
    showScheduleMessage(
      "Please enter at least one valid email address that should receive the report.",
      true
    );
    scheduleEmail?.focus();
    return;
  }

  if (!payload.time) {
    showScheduleMessage(
      "Please select the scan time.",
      true
    );
    scheduleTime?.focus();
    return;
  }

  saveScheduleButton.disabled = true;
  saveScheduleButton.textContent = "Saving…";

  showScheduleMessage("Verifying email domain(s) and saving your scan schedule…");

  try {
    const response = await fetch("/api/schedule", {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify(payload)
    });

    const data = await readJsonResponse(response);

    if (!response.ok) {
      throw new Error(
        data.error || "Unable to save the schedule."
      );
    }

    const savedList = Array.isArray(data.schedule?.emails) && data.schedule.emails.length
      ? data.schedule.emails
      : payload.emails;
    setRecipientChipsFromList(savedList);

    setScheduleActiveState(true);
    setScheduleStatus(true, "Schedule active");
    setScheduledScanRunning(Boolean(data.running));

    const activeSchedule = data.schedule || payload;
    showToast(`Schedule saved: ${formatScheduleSummary(activeSchedule).replace(/^Audit is scheduled\s*/i, "").replace(/\.\s*$/, "")}`);
    showScheduleMessage(
      `${formatScheduleSummary(activeSchedule)} Report will be emailed to ${savedList.join(", ")}.${formatNextRun(data.nextRunAt, activeSchedule.timezone)}`
    );

    await pollLatestScheduledScan();
  } catch (error) {
    showScheduleMessage(
      error.message || "Unable to save the schedule.",
      true
    );
  } finally {
    saveScheduleButton.disabled = false;
    saveScheduleButton.textContent = "Save Schedule";
  }
});

disableScheduleButton?.addEventListener("click", async () => {
  disableScheduleButton.disabled = true;
  disableScheduleButton.textContent = "Disabling…";

  showScheduleMessage("Disabling the saved schedule…");

  try {
    const response = await fetch("/api/schedule", {
      method: "DELETE"
    });

    const data = await readJsonResponse(response);

    if (!response.ok) {
      throw new Error(
        data.error || "Unable to disable the schedule."
      );
    }

    setScheduleActiveState(false);
    setScheduleStatus(false, "Not scheduled");
    setScheduledScanRunning(Boolean(data.running));
    clearModernEmailStatusCard();

    showScheduleMessage(
      data.message || "The scheduled scan has been disabled."
    );
    showToast("Schedule disabled");
  } catch (error) {
    showScheduleMessage(
      error.message || "Unable to disable the schedule.",
      true
    );
  } finally {
    disableScheduleButton.disabled = false;
    disableScheduleButton.textContent = "Disable Schedule";
  }
});

scheduleFrequency?.addEventListener(
  "change",
  updateScheduleFields
);

/* Load saved schedule when the page opens */

async function checkSession() {
  try {
    const response = await nativeFetch("/api/session", { cache: "no-store" });
    if (!response.ok) return { ok: true, authEnabled: false };
    const session = await response.json();
    if (session.authEnabled && !session.authenticated) {
      redirectToLogin();
      return { ok: false };
    }
    return { ok: true, authEnabled: Boolean(session.authEnabled) };
  } catch {
    // If the check itself fails, show the app; API calls still need a session.
    return { ok: true, authEnabled: false };
  }
}

function setupSignOut(authEnabled) {
  const button = document.getElementById("signOutButton");
  if (!button) return;
  button.hidden = !authEnabled;
  button.addEventListener("click", async () => {
    button.disabled = true;
    await nativeFetch("/api/logout", { method: "POST" }).catch(() => {});
    window.location.replace("/login");
  });
}

// Opened from an email link such as /?run=42: show that audit.
async function openRunFromUrl() {
  const params = new URLSearchParams(window.location.search);
  const runId = params.get("run");
  if (!runId) return;
  try {
    await openAuditRun(runId, { scroll: true });
  } catch (error) {
    if (scanMessage) {
      scanMessage.className = "scan-message error";
      scanMessage.textContent = error.message || "That audit could not be opened.";
    }
  }
}

async function startApp() {
  const session = await checkSession();
  if (!session.ok) return;

  document.documentElement.classList.remove("auth-pending");
  setupSignOut(session.authEnabled);

  updateScheduleFields();
  loadSchedule();
  showLoadingPlaceholders();
  await loadHistory();
  openRunFromUrl();
  // Poll faster while a scheduled audit is running, so the manual button
  // locks and unlocks within a second or two.
  (function schedulePoll() {
    setTimeout(async () => {
      await pollLatestScheduledScan();
      schedulePoll();
    }, scheduledScanRunning ? 1500 : 3000);
  })();
}

startApp();
// Coming back with the browser's Back button can restore the old page from
// cache (including typed values); reset the form in that case as well.
window.addEventListener("pageshow", event => {
  if (event.persisted) {
    resetScheduleForm();
    loadSchedule();
  }
});

/* Recent Audits: when the list reaches its last (or first) audit,
   hand the same scroll straight to the page instead of getting stuck. */
(function enableHistoryScrollHandoff() {
  function attach() {
    const list = document.getElementById("historyList");
    if (!list || list.dataset.scrollHandoff) return;
    list.dataset.scrollHandoff = "1";

    list.addEventListener("wheel", event => {
      if (event.ctrlKey || event.deltaY === 0) return;     // ignore zoom / sideways scroll
      if (list.scrollHeight <= list.clientHeight) return;  // no inner scroll, page scrolls normally

      const atTop = list.scrollTop <= 0;
      const atBottom = list.scrollTop + list.clientHeight >= list.scrollHeight - 1;
      const goingDown = event.deltaY > 0;

      if ((goingDown && atBottom) || (!goingDown && atTop)) {
        event.preventDefault();
        // deltaMode 1 = lines, 2 = pages; convert to pixels
        const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? window.innerHeight : 1;
        window.scrollBy({ top: event.deltaY * unit, left: 0 });
      }
    }, { passive: false });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", attach);
  } else {
    attach();
  }
})();

/* "Back to top" button for the long results list */
(function enableBackToTop() {
  function attach() {
    if (document.getElementById("backToTopButton")) return;
    const button = document.createElement("button");
    button.type = "button";
    button.id = "backToTopButton";
    button.className = "back-to-top";
    button.setAttribute("aria-label", "Back to the top of the results");
    button.innerHTML = `<span aria-hidden="true">↑</span> Back to top`;
    document.body.appendChild(button);

    const target = () => document.getElementById("resultsSection") || document.querySelector(".results-section");

    let ticking = false;
    const update = () => {
      ticking = false;
      const section = target();
      const visible = Boolean(section && !section.hidden && section.offsetParent !== null);
      const top = visible ? section.getBoundingClientRect().top + window.scrollY : 0;
      button.classList.toggle("is-visible", visible && window.scrollY > top + 500);
    };
    window.addEventListener("scroll", () => {
      if (!ticking) {
        ticking = true;
        requestAnimationFrame(update);
      }
    }, { passive: true });
    window.addEventListener("resize", update);

    button.addEventListener("click", () => {
      const section = target();
      if (section) section.scrollIntoView({ behavior: "smooth", block: "start" });
      else window.scrollTo({ top: 0, behavior: "smooth" });
    });
    update();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", attach);
  } else {
    attach();
  }
})();

/* =========================================================
   Print summary: a clean summary of the audit being shown,
   for printing or "Save as PDF". Always light colours.
========================================================= */

function isResultsShowing() {
  return Boolean(currentAuditData && resultsSection && !resultsSection.hidden);
}

function buildPrintSummaryHtml(data, events) {
  const esc = value => escapeHtml(cleanDisplay(value) || "");
  const where = event => esc(normalizeDisplayLocation(getActualPageLocation(event)));
  const total = events.length;
  const expired = events.filter(e => e.status === "expired");
  const upcomingCount = total - expired.length;
  const newCards = events.filter(isNewCard);
  const soon = events.filter(isEndingSoon)
    .sort((a, b) => (Number(a.endsInDays) || 0) - (Number(b.endsInDays) || 0));
  const broken = events.filter(hasLinkIssue);

  // Events per page section, in page order.
  const sections = new Map();
  for (const event of events) {
    const { section } = splitPageLocation(event);
    const row = sections.get(section) || { total: 0, expired: 0, newCards: 0, soon: 0, broken: 0 };
    row.total += 1;
    if (event.status === "expired") row.expired += 1;
    if (isNewCard(event)) row.newCards += 1;
    if (isEndingSoon(event)) row.soon += 1;
    if (hasLinkIssue(event)) row.broken += 1;
    sections.set(section, row);
  }

  // One row per event: the same event listed in several places (for
  // example one card per state) is shown once, with where it is listed.
  const grouped = (items, extraKey = () => "") => {
    const rows = new Map();
    for (const event of items) {
      const key = [cleanDisplay(event.title), cleanDisplay(event.date), extraKey(event)].join("|");
      if (!rows.has(key)) rows.set(key, { event, places: [] });
      rows.get(key).places.push(splitPageLocation(event));
    }
    return [...rows.values()];
  };

  const placesHtml = places => {
    const bySection = new Map();
    for (const { section, sub } of places) {
      if (!bySection.has(section)) bySection.set(section, []);
      if (sub) bySection.get(section).push(sub);
    }
    return [...bySection.entries()].map(([section, subs]) => {
      if (!subs.length) return escapeHtml(section);
      if (subs.length > 4) return `${escapeHtml(section)}: ${subs.length} states`;
      return `${escapeHtml(section)}: ${subs.map(escapeHtml).join(", ")}`;
    }).join("<br>");
  };

  const cardsNote = (items, rows) =>
    rows.length < items.length
      ? ` (${items.length} cards, ${rows.length} event${rows.length === 1 ? "" : "s"})`
      : ` (${items.length})`;

  const newRows = grouped(newCards);
  const expiredRows = grouped(expired);
  const soonRows = grouped(soon, e => describeEndsIn(e.endsInDays));
  const brokenRows = grouped(broken, e => describeLinkIssue(e) || "");

  const tile = (label, value, tone = "") =>
    `<div class="pr-tile ${tone}"><span>${label}</span><strong>${value}</strong></div>`;

  const list = (title, tone, head, rows, note = "") => rows.length ? `
    <section class="pr-block">
      <h2 class="pr-h2 ${tone}">${title}${note}</h2>
      <table class="pr-table">
        <thead><tr>${head.map(h => `<th>${h}</th>`).join("")}</tr></thead>
        <tbody>${rows.join("")}</tbody>
      </table>
    </section>` : "";

  const attention = newCards.length + soon.length + expired.length + broken.length;
  const kind = data.kind === "scheduled" ? "Scheduled audit" : "Manual audit";

  return `
    <header class="pr-head">
      <div>
        <p class="pr-eyebrow">Events Content Monitor · Audit summary</p>
        <h1>${kind}${data.runId ? ` #${escapeHtml(String(data.runId))}` : ""}</h1>
      </div>
      <p class="pr-printed">Printed ${escapeHtml(formatDate(new Date().toISOString()))}</p>
    </header>

    <dl class="pr-details">
      <div><dt>Audited on</dt><dd>${escapeHtml(formatDate(data.scannedAt))}</dd></div>
      <div><dt>Page</dt><dd>${esc(data.pageUrl)}</dd></div>
    </dl>

    <div class="pr-tiles">
      ${tile("Events", total)}
      ${tile("Expired", expired.length, expired.length ? "is-red" : "")}
      ${tile("Upcoming", upcomingCount, "is-green")}
      ${tile("Ending soon", soon.length, soon.length ? "is-plum" : "")}
      ${tile("New cards", newCards.length, newCards.length ? "is-amber" : "")}
      ${tile("Broken links", broken.length, broken.length ? "is-red" : "")}
    </div>

    <p class="pr-verdict ${attention ? "" : "is-clear"}">
      ${attention
        ? "Items that need attention are listed below."
        : "All clear: no expired events, new cards, events ending soon or broken links."}
    </p>

    <section class="pr-block">
      <h2 class="pr-h2">Events by page section</h2>
      <table class="pr-table pr-sections">
        <thead><tr><th>Section</th><th>Events</th><th>Expired</th><th>New</th><th>Ending soon</th><th>Broken links</th></tr></thead>
        <tbody>
          ${[...sections.entries()].map(([name, row]) => `
            <tr><td>${escapeHtml(name)}</td><td>${row.total}</td><td>${row.expired || "–"}</td><td>${row.newCards || "–"}</td><td>${row.soon || "–"}</td><td>${row.broken || "–"}</td></tr>`).join("")}
          <tr class="pr-total"><td>Total</td><td>${total}</td><td>${expired.length || "–"}</td><td>${newCards.length || "–"}</td><td>${soon.length || "–"}</td><td>${broken.length || "–"}</td></tr>
        </tbody>
      </table>
    </section>

    ${list("New cards", "is-amber", ["Event", "Date", "Page location"],
      newRows.map(({ event: e, places }) => `<tr><td>${esc(e.title) || "Untitled event"}</td><td>${esc(e.date)}</td><td>${placesHtml(places)}</td></tr>`),
      cardsNote(newCards, newRows))}
    ${list("Expired events", "is-red", ["Event", "Date", "Page location"],
      expiredRows.map(({ event: e, places }) => `<tr><td>${esc(e.title) || "Untitled event"}</td><td>${esc(e.date)}</td><td>${placesHtml(places)}</td></tr>`),
      cardsNote(expired, expiredRows))}
    ${list(`Events ending soon, within ${ENDING_SOON_DAYS} days`, "is-plum", ["Event", "Date", "Ends", "Page location"],
      soonRows.map(({ event: e, places }) => `<tr><td>${esc(e.title) || "Untitled event"}</td><td>${esc(e.date)}</td><td class="pr-nowrap">${escapeHtml(describeEndsIn(e.endsInDays))}</td><td>${placesHtml(places)}</td></tr>`),
      cardsNote(soon, soonRows))}
    ${list("Broken registration links", "is-red", ["Event", "Page location", "Reason"],
      brokenRows.map(({ event: e, places }) => `<tr><td>${esc(e.title) || "Untitled event"}</td><td>${placesHtml(places)}</td><td>${escapeHtml(describeLinkIssue(e) || "Link could not be opened.")}</td></tr>`),
      cardsNote(broken, brokenRows))}

    <footer class="pr-foot">Events Content Monitor · Read-only monitoring · Full details are in the Excel report.</footer>
  `;
}

let printTitleBefore = null;

function preparePrintSummary() {
  if (!isResultsShowing()) return false;
  let sheet = document.getElementById("printReport");
  if (!sheet) {
    sheet = document.createElement("div");
    sheet.id = "printReport";
    sheet.className = "print-report";
    sheet.setAttribute("aria-hidden", "true");
    document.body.appendChild(sheet);
  }
  sheet.innerHTML = buildPrintSummaryHtml(currentAuditData, latestResults);
  document.documentElement.classList.add("print-summary");

  // "Save as PDF" uses the page title as the file name.
  if (printTitleBefore === null) printTitleBefore = document.title;
  const day = String(currentAuditData.scannedAt || "").slice(0, 10);
  document.title = `Event audit${currentAuditData.runId ? ` #${currentAuditData.runId}` : ""}${day ? ` ${day}` : ""} summary`;
  return true;
}

function clearPrintSummary() {
  document.documentElement.classList.remove("print-summary");
  if (printTitleBefore !== null) {
    document.title = printTitleBefore;
    printTitleBefore = null;
  }
}

function printSummary() {
  if (!isResultsShowing()) {
    showToast("Open or run an audit first, then print its summary.", { type: "info" });
    return;
  }
  preparePrintSummary();
  window.print();
}

// Ctrl+P while an audit is shown prints the same summary.
window.addEventListener("beforeprint", () => {
  if (!document.documentElement.classList.contains("print-summary")) preparePrintSummary();
});
window.addEventListener("afterprint", clearPrintSummary);

document.getElementById("printButton")?.addEventListener("click", printSummary);

/* =========================================================
   Keyboard shortcuts (ignored while typing in a field)
========================================================= */

const SHORTCUTS = [
  ["/", "Search the audited events"],
  ["E", "Export the report (selected format)"],
  ["P", "Print summary / save as PDF"],
  ["D", "Switch dark / light mode"],
  ["1 – 5", "Filter: All, Expired, Upcoming, New cards, Ending soon"],
  ["Esc", "Clear the search or close a window"],
  ["?", "Show these shortcuts"]
];

const SHORTCUT_FILTERS = ["all", "expired", "upcoming", "new", "ending-soon"];

function isTypingTarget(element) {
  if (!element) return false;
  if (element.isContentEditable) return true;
  const tag = element.tagName;
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  if (tag !== "INPUT") return false;
  const type = (element.getAttribute("type") || "text").toLowerCase();
  return !["button", "checkbox", "radio", "submit", "reset", "range", "color", "file"].includes(type);
}

function openShortcutsHelp() {
  const modal = createModal("shortcutsModal", "shortcuts-modal");
  modal.querySelector(".event-modal-heading").innerHTML = `<h2>Keyboard shortcuts</h2>`;
  modal.querySelector(".event-modal-body").innerHTML = `
    <table class="shortcut-table">
      <tbody>
        ${SHORTCUTS.map(([key, text]) => `<tr><td><kbd>${escapeHtml(key)}</kbd></td><td>${escapeHtml(text)}</td></tr>`).join("")}
      </tbody>
    </table>
    <p class="event-modal-muted shortcut-note">Shortcuts don't work while you are typing in a field. The filter, search, export and print keys need an audit on screen.</p>
  `;
  openModal(modal);
}

function needResults() {
  if (isResultsShowing()) return true;
  showToast("Open or run an audit first.", { type: "info" });
  return false;
}

document.addEventListener("keydown", event => {
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  const key = event.key;
  const typing = isTypingTarget(event.target);

  if (key === "Escape") {
    const search = document.getElementById("resultsSearchInput");
    if (!document.querySelector(".event-modal-overlay.is-open") && search && search.value) {
      search.value = "";
      resultsSearchQuery = "";
      renderEvents(false);
      search.blur();
    }
    return;
  }

  if (typing || document.querySelector(".event-modal-overlay.is-open")) return;

  if (key === "?") {
    event.preventDefault();
    openShortcutsHelp();
    return;
  }

  if (key === "/") {
    event.preventDefault();
    if (!needResults()) return;
    const search = document.getElementById("resultsSearchInput");
    if (search) {
      search.scrollIntoView({ behavior: "smooth", block: "center" });
      search.focus({ preventScroll: true });
      search.select();
    }
    return;
  }

  const lower = key.toLowerCase();

  if (lower === "e") {
    event.preventDefault();
    if (!needResults()) return;
    if (exportButton && !exportButton.disabled) exportResults();
    return;
  }

  if (lower === "p") {
    event.preventDefault();
    printSummary();
    return;
  }

  if (lower === "d") {
    event.preventDefault();
    if (window.ecmTheme) {
      const theme = window.ecmTheme.toggle();
      showToast(theme === "dark" ? "Dark mode on" : "Light mode on", { type: "info" });
    }
    return;
  }

  if (/^[1-5]$/.test(key)) {
    event.preventDefault();
    if (!needResults()) return;
    const pill = document.querySelector(`#resultsFilterPills [data-filter-value="${SHORTCUT_FILTERS[Number(key) - 1]}"]`);
    if (pill) pill.click();
  }
}, true); // runs before the window's own Esc handler, so Esc closes a window without also clearing the search
