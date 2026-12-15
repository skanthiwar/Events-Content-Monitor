require("dotenv").config();

const express = require("express");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const dns = require("dns").promises;
const cron = require("node-cron");
const nodemailer = require("nodemailer");
const ExcelJS = require("exceljs");
const Database = require("better-sqlite3");
const { Pool } = require("pg");
const { DateTime } = require("luxon");
const chrono = require("chrono-node");

const IS_VERCEL = Boolean(process.env.VERCEL || process.env.VERCEL_ENV);
const BASE_DIR = IS_VERCEL ? "/tmp" : __dirname;

let localPlaywright = null;

if (!IS_VERCEL) {
  try {
    localPlaywright = require("playwright");
  } catch (err) {
    console.error("Failed to load local playwright package:", err.message);
  }
}

const app = express();
const PORT = process.env.PORT || 3000;

const DATA_DIR = path.join(BASE_DIR, "data");
const SCREENSHOTS_DIR = path.join(DATA_DIR, "screenshots");
const SCHEDULE_FILE = path.join(DATA_DIR, "schedule.json");
const DATABASE_FILE = path.join(DATA_DIR, "event-audit.db");
const SCREENSHOT_RETENTION_DAYS = Math.max(
  1,
  Number(process.env.SCREENSHOT_RETENTION_DAYS || 30)
);
const SCREENSHOT_CLEANUP_CRON = process.env.SCREENSHOT_CLEANUP_CRON || "0 2 * * *";
const DEFAULT_EVENT_TZ = process.env.DEFAULT_EVENT_TZ || "America/Chicago";

try {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!IS_VERCEL) {
    fs.mkdirSync(SCREENSHOTS_DIR, { recursive: true });
  }
} catch (err) {
  console.error("Failed to create working directories:", err.message);
}

app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public")));
app.use("/assets", express.static(path.join(__dirname, "assets")));
app.get("/favicon.ico", (req, res) => {
  res.redirect(302, "/assets/SP-Logo-Secondary.gif");
});

/* =========================================================
   SUPABASE POSTGRES STATE STORAGE (monitor_state)
========================================================= */

const SUPABASE_DB_URL = process.env.SUPABASE_DB_URL || "";

let pgPool = null;
let supabaseSchemaReady = false;

if (SUPABASE_DB_URL) {
  pgPool = new Pool({
    connectionString: SUPABASE_DB_URL,
    max: IS_VERCEL ? 1 : 5,
    idleTimeoutMillis: 10000,
    connectionTimeoutMillis: 10000,
    ssl: { rejectUnauthorized: false }
  });
}

async function initSupabaseSchema() {
  if (!pgPool || supabaseSchemaReady) return;
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS monitor_state (
      state_key TEXT PRIMARY KEY,
      payload JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  supabaseSchemaReady = true;
}

async function saveMonitorState(stateKey, payload) {
  if (!pgPool || !stateKey) return;
  await initSupabaseSchema();
  await pgPool.query(
    `
      INSERT INTO monitor_state (state_key, payload, updated_at)
      VALUES ($1, $2::jsonb, NOW())
      ON CONFLICT (state_key)
      DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()
    `,
    [stateKey, JSON.stringify(payload)]
  );
}

async function loadMonitorState(stateKey) {
  if (!pgPool || !stateKey) return null;
  await initSupabaseSchema();
  const res = await pgPool.query(
    `SELECT payload FROM monitor_state WHERE state_key = $1`,
    [stateKey]
  );
  return res.rows[0]?.payload ?? null;
}

async function deleteMonitorState(stateKey) {
  if (!pgPool || !stateKey) return;
  await initSupabaseSchema();
  await pgPool.query(
    `DELETE FROM monitor_state WHERE state_key = $1`,
    [stateKey]
  );
}

/* =========================================================
   SQLITE DATABASE & SCREENSHOT CLEANUP (LOCAL / NON-VERCEL)
========================================================= */

let db = null;
let saveScreenshotStatement = null;
let getScreenshotStatement = null;
let deleteExpiredScreenshotsStatement = null;

if (!IS_VERCEL) {
  try {
    db = new Database(DATABASE_FILE);
    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");

    db.exec(`
      CREATE TABLE IF NOT EXISTS event_screenshots (
        event_id TEXT PRIMARY KEY,
        event_title TEXT,
        source_url TEXT,
        screenshot BLOB NOT NULL,
        mime_type TEXT NOT NULL DEFAULT 'image/png',
        captured_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_screenshot_captured_at
      ON event_screenshots(captured_at);
    `);

    saveScreenshotStatement = db.prepare(`
      INSERT INTO event_screenshots (
        event_id,
        event_title,
        source_url,
        screenshot,
        mime_type,
        captured_at
      )
      VALUES (
        @eventId,
        @eventTitle,
        @sourceUrl,
        @screenshot,
        @mimeType,
        @capturedAt
      )
      ON CONFLICT(event_id)
      DO UPDATE SET
        event_title = excluded.event_title,
        source_url = excluded.source_url,
        screenshot = excluded.screenshot,
        mime_type = excluded.mime_type,
        captured_at = excluded.captured_at
    `);

    getScreenshotStatement = db.prepare(`
      SELECT screenshot, mime_type, event_title, captured_at
      FROM event_screenshots
      WHERE event_id = ?
    `);

    deleteExpiredScreenshotsStatement = db.prepare(`
      DELETE FROM event_screenshots
      WHERE datetime(captured_at) < datetime('now', ?)
    `);
  } catch (error) {
    console.error("SQLite initialization failed:", error.message);
  }
}

function cleanupScreenshotFolder(cutoffMs) {
  if (IS_VERCEL || !fs.existsSync(SCREENSHOTS_DIR)) {
    return 0;
  }

  let deletedFiles = 0;
  const entries = fs.readdirSync(SCREENSHOTS_DIR, { withFileTypes: true });

  for (const entry of entries) {
    if (!entry.isFile()) continue;

    const fullPath = path.join(SCREENSHOTS_DIR, entry.name);
    try {
      const stats = fs.statSync(fullPath);
      if (stats.mtimeMs < cutoffMs) {
        fs.unlinkSync(fullPath);
        deletedFiles++;
      }
    } catch (error) {
      console.error(`Failed to remove screenshot file ${entry.name}:`, error.message);
    }
  }

  return deletedFiles;
}

function cleanupOldScreenshots() {
  if (IS_VERCEL) return;

  try {
    const modifier = `-${SCREENSHOT_RETENTION_DAYS} days`;
    const dbResult = deleteExpiredScreenshotsStatement
      ? deleteExpiredScreenshotsStatement.run(modifier)
      : { changes: 0 };
    const cutoffMs = Date.now() - SCREENSHOT_RETENTION_DAYS * 24 * 60 * 60 * 1000;
    const deletedFiles = cleanupScreenshotFolder(cutoffMs);

    if (dbResult.changes > 0 || deletedFiles > 0) {
      console.log(
        `Screenshot cleanup (${SCREENSHOT_RETENTION_DAYS}d retention): removed ${dbResult.changes} DB row(s) and ${deletedFiles} file(s).`
      );
    }
  } catch (error) {
    console.error("Screenshot cleanup failed:", error.message);
  }
}

cleanupOldScreenshots();

function createEventId(event) {
  const identity = [
    event.sourceUrl || "",
    event.title || "",
    event.date || "",
    event.pageLocation || "",
    event.venue || "",
    String(event.index ?? "")
  ].join("|");

  return crypto
    .createHash("sha256")
    .update(identity.toLowerCase())
    .digest("hex");
}

function saveScreenshotToDatabase(event, screenshotBuffer) {
  if (!event.eventId || !Buffer.isBuffer(screenshotBuffer)) {
    throw new Error("Invalid screenshot data.");
  }

  const capturedAt = new Date().toISOString();

  if (saveScreenshotStatement) {
    saveScreenshotStatement.run({
      eventId: event.eventId,
      eventTitle: event.title || "Untitled event",
      sourceUrl: event.sourceUrl || "",
      screenshot: screenshotBuffer,
      mimeType: "image/png",
      capturedAt
    });
  }

  const screenshotUrl = `/api/screenshots/${encodeURIComponent(event.eventId)}`;

  event.screenshotUrl = screenshotUrl;
  event.screenshotAvailable = true;
  event.screenshotCapturedAt = capturedAt;

  return { screenshotUrl, capturedAt };
}

function getScreenshotFromDatabase(eventId) {
  if (!getScreenshotStatement) return null;
  return getScreenshotStatement.get(eventId);
}

/* =========================================================
   SCREENSHOT API
========================================================= */

app.get("/api/screenshots/:eventId", (req, res) => {
  const eventId = String(req.params.eventId || "").trim();

  if (!/^[a-f0-9]{64}$/i.test(eventId)) {
    return res.status(400).json({
      error: "Invalid screenshot ID."
    });
  }

  try {
    const screenshot = getScreenshotFromDatabase(eventId.toLowerCase());

    if (!screenshot) {
      return res.status(404).json({
        error: "Screenshot unavailable."
      });
    }

    res.set({
      "Content-Type": screenshot.mime_type,
      "Content-Length": screenshot.screenshot.length,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff"
    });

    return res.send(screenshot.screenshot);
  } catch (error) {
    console.error("Screenshot retrieval failed:", error.message);

    return res.status(500).json({
      error: "Unable to retrieve screenshot."
    });
  }
});

/* =========================================================
   SCHEDULE & CLEANUP STATE
========================================================= */

let scheduledTask = null;
let screenshotCleanupTask = null;
let savedSchedule = null;
let scheduledScanRunning = false;
let latestScheduledScan = null;

const TIME_ZONES = {
  CT: "America/Chicago",
  CST: "America/Chicago",
  CDT: "America/Chicago",
  ET: "America/New_York",
  EST: "America/New_York",
  EDT: "America/New_York",
  MT: "America/Denver",
  MST: "America/Denver",
  MDT: "America/Denver",
  PT: "America/Los_Angeles",
  PST: "America/Los_Angeles",
  PDT: "America/Los_Angeles"
};

/* =========================================================
   EVENT DATE PARSING
========================================================= */

function parseEventEnd(dateText) {
  if (!dateText) {
    return {
      status: "parsed",
      reason: "Date is missing (defaulted to upcoming)",
      endIso: null
    };
  }

  const zoneMatch = dateText.match(
    /\b(CT|CST|CDT|ET|EST|EDT|MT|MST|MDT|PT|PST|PDT)\b/i
  );

  const zoneCode = zoneMatch
    ? zoneMatch[1].toUpperCase()
    : null;

  const zone = zoneCode ? TIME_ZONES[zoneCode] : DEFAULT_EVENT_TZ;

  const rangeMatch = dateText.match(
    /(\d{1,2}:\d{2}\s*[AP]M)\s*(?:-|–|to)\s*(\d{1,2}:\d{2}\s*[AP]M)/i
  );

  const endTime = rangeMatch
    ? rangeMatch[2].replace(/\s+/g, " ").trim().toUpperCase()
    : null;

  let datePart = dateText
    .replace(/^\s*(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),?\s*/i, "")
    .replace(/\d{1,2}:\d{2}\s*[AP]M\s*(?:-|–|to)\s*\d{1,2}:\d{2}\s*[AP]M/i, "")
    .replace(/\b(CT|CST|CDT|ET|EST|EDT|MT|MST|MDT|PT|PST|PDT)\b/i, "")
    .trim();

  const formats = [
    "MMMM d, yyyy",
    "MMM d, yyyy",
    "M/d/yyyy",
    "MM/dd/yyyy",
    "yyyy-MM-dd"
  ];

  let parsed = null;

  for (const format of formats) {
    const candidate = DateTime.fromFormat(datePart, format, {
      zone
    });

    if (candidate.isValid) {
      parsed = candidate;
      break;
    }
  }

  if (!parsed) {
    const results = chrono.parse(datePart, new Date());

    if (results.length) {
      const date = results[0].start.date();

      parsed = DateTime.fromJSDate(date, {
        zone
      });
    }
  }

  if (!parsed || !parsed.isValid) {
    return {
      status: "parsed",
      reason: "Could not confidently parse event date (defaulted to upcoming)",
      endIso: null
    };
  }

  if (endTime) {
    const time = DateTime.fromFormat(endTime, "h:mm a", {
      zone
    });

    if (!time.isValid) {
      return {
        status: "parsed",
        reason: "Could not parse event end time (defaulted to upcoming)",
        endIso: null
      };
    }

    parsed = parsed.set({
      hour: time.hour,
      minute: time.minute,
      second: 0,
      millisecond: 0
    });
  } else {
    parsed = parsed.endOf("day");
  }

  return {
    status: "parsed",
    reason: null,
    endIso: parsed.toUTC().toISO()
  };
}

/* =========================================================
   REGISTRATION LINK VALIDATION
========================================================= */

async function checkSingleRegistrationLink(rawUrl) {
  const trimmed = String(rawUrl || "").trim();

  if (!trimmed) {
    return {
      ok: false,
      finding: "Missing registration link."
    };
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
    if (!["http:", "https:"].includes(parsed.protocol)) {
      return {
        ok: false,
        finding: `Unsupported registration link protocol (${parsed.protocol}): ${trimmed}`
      };
    }
  } catch {
    return {
      ok: false,
      finding: `Malformed registration link: ${trimmed}`
    };
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 5000);

  try {
    let response = await fetch(parsed.href, {
      method: "HEAD",
      redirect: "follow",
      signal: controller.signal
    });

    if (response.status === 405 || response.status === 403) {
      response = await fetch(parsed.href, {
        method: "GET",
        redirect: "follow",
        signal: controller.signal
      });
    }

    if (response.status >= 400) {
      return {
        ok: false,
        finding: `Registration link returned HTTP ${response.status}: ${parsed.href}`
      };
    }

    return { ok: true, finding: null };
  } catch (error) {
    const reason =
      error?.name === "AbortError"
        ? "request timed out"
        : (error?.message || "unreachable");

    return {
      ok: false,
      finding: `Registration link unreachable (${reason}): ${parsed.href}`
    };
  } finally {
    clearTimeout(timeoutId);
  }
}

async function attachRegistrationLinkChecks(events, concurrency = 5) {
  const queue = [...events];
  const workers = Array.from(
    { length: Math.min(concurrency, queue.length) },
    async () => {
      while (queue.length > 0) {
        const event = queue.shift();
        if (!event) continue;

        const check = await checkSingleRegistrationLink(event.registrationUrl);
        event.registrationLinkValid = check.ok;

        if (!check.ok && check.finding) {
          if (!Array.isArray(event.findings)) {
            event.findings = [];
          }
          if (!event.findings.includes(check.finding)) {
            event.findings.push(check.finding);
          }
          event.statusReason = event.statusReason
            ? `${event.statusReason}; ${check.finding}`
            : check.finding;
        }
      }
    }
  );

  await Promise.all(workers);
}

/* =========================================================
   PAGE INTERACTION HELPERS (LOCAL PLAYWRIGHT)
========================================================= */

async function clickVisibleTabCandidates(page) {
  const selectors = [
    '[role="tab"]',
    ".nav-tabs a",
    ".nav-tabs button",
    ".tabs a",
    ".tabs button",
    '[data-toggle="tab"]',
    '[data-bs-toggle="tab"]'
  ];

  const seen = new Set();

  for (const selector of selectors) {
    const count = await page.locator(selector).count().catch(() => 0);

    for (let i = 0; i < Math.min(count, 40); i++) {
      const locator = page.locator(selector).nth(i);

      const visible = await locator
        .isVisible()
        .catch(() => false);

      if (!visible) continue;

      const label = (
        await locator.innerText().catch(() => "")
      ).replace(/\s+/g, " ").trim();

      if (!label || seen.has(label)) continue;

      seen.add(label);

      await locator.click({
        timeout: 2500
      }).catch(() => {});

      await page.waitForTimeout(300);
    }
  }
}

async function expandAccordions(page) {
  const selectors = [
    'button[aria-expanded="false"]',
    '[role="button"][aria-expanded="false"]',
    ".accordion button",
    ".accordion-header",
    ".panel-title a",
    '[data-toggle="collapse"]',
    '[data-bs-toggle="collapse"]'
  ];

  for (const selector of selectors) {
    const count = await page.locator(selector).count().catch(() => 0);

    for (let i = 0; i < Math.min(count, 100); i++) {
      const item = page.locator(selector).nth(i);

      if (!(await item.isVisible().catch(() => false))) {
        continue;
      }

      await item.click({
        timeout: 1500
      }).catch(() => {});

      await page.waitForTimeout(120);
    }
  }

  await page.locator("details")
    .evaluateAll(nodes => {
      nodes.forEach(node => {
        node.open = true;
      });
    })
    .catch(() => {});
}

/* =========================================================
   EVENT CARD EXTRACTION & PAGE LOCATION
========================================================= */

async function extractCards(page, pageUrl) {
  return page.evaluate(sourceUrl => {
    const clean = element =>
      (element?.innerText || "")
        .replace(/\u00a0/g, " ")
        .replace(/\s+/g, " ")
        .trim();

    const absolute = value => {
      try {
        return new URL(value, sourceUrl).href;
      } catch {
        return value || "";
      }
    };

    const getLabel = (container, selectors) => {
      if (!container) return "";

      for (const selector of selectors) {
        const element = container.querySelector(selector);
        const text = clean(element);
        if (text) return text;
      }

      return "";
    };

    const cards = Array.from(
      document.querySelectorAll(".event-card")
    );

    return cards.map((card, index) => {
      const body = card.querySelector(".event-body") || card;

      const title =
        clean(body.querySelector("h1, h2, h3, h4, .event-title, .card-title")) ||
        "Untitled event";

      const date = clean(
        card.querySelector(".event-card__date, .event-date, time, .date")
      );

      const credit =
        clean(
          card.querySelector(
            ".event-card__credits, .event-credits, .ce-credits, .credit-text, .credits"
          )
        ) || "Not available";

      const venue =
        clean(
          card.querySelector(
            ".event-card__venue, .event-venue, .event-location, .venue, .location"
          )
        ) || "Not available";

      const description =
        clean(
          card.querySelector(
            ".event-card__description, .event-description, .event-summary, .card-text, p"
          )
        ) || "Not available";

      const link = card.querySelector(
        ".event-body a[href], a[href]"
      );

      const image = card.querySelector(".event-image img, img");

      const tabPanel = card.closest('[role="tabpanel"]');
      let tab = "";

      if (tabPanel?.id) {
        const escapedId = typeof CSS !== "undefined" && typeof CSS.escape === "function"
          ? CSS.escape(tabPanel.id)
          : tabPanel.id.replace(/([^\w-])/g, "\\$1");

        const tabButton = document.querySelector(`[aria-controls="${escapedId}"]`);
        tab = clean(tabButton);

        if (!tab) {
          const tabLink = document.querySelector(`a[href="#${escapedId}"]`);
          tab = clean(tabLink);
        }
      }

      const accordion = card.closest(
        ".accordion-item, .panel, details, [class*='accordion']"
      );

      const accordionName = getLabel(accordion, [
        ".accordion-header",
        ".accordion-button",
        ".panel-heading",
        ".panel-title",
        "summary",
        "[data-toggle='collapse']",
        "[data-bs-toggle='collapse']",
        "h2",
        "h3",
        "h4",
        "button"
      ]);

      const categoryContainer = card.closest(
        ".event-category, .event-category-section, .category-content, .category-section"
      );

      let category = getLabel(categoryContainer, [
        ".category-title",
        ".event-category-title",
        "h2",
        "h3",
        "h4"
      ]);

      if (!category) {
        let current = card.parentElement;
        let steps = 0;

        while (current && current !== document.body && !category && steps < 8) {
          const heading = current.querySelector(
            ":scope > h2, :scope > h3, :scope > h4, :scope > .category-title, :scope > .event-category-title"
          );
          const text = clean(heading);
          if (text && text !== title) {
            category = text;
          }
          current = current.parentElement;
          steps++;
        }
      }

      const locationSegments = [
        tab,
        category,
        accordionName
      ].filter((part, i, arr) => part && arr.indexOf(part) === i);

      const pageLocation = locationSegments.join(" / ");

      return {
        index: index + 1,
        title,
        date,
        credit,
        venue,
        description,
        tab,
        category,
        accordion: accordionName,
        pageLocation,
        location: pageLocation,
        registrationUrl: link
          ? absolute(link.getAttribute("href"))
          : "",
        imageUrl: image
          ? absolute(image.getAttribute("src"))
          : "",
        sourceUrl
      };
    });
  }, pageUrl);
}

/* =========================================================
   LIGHTWEIGHT VERCEL HTML SCANNER
========================================================= */

function decodeHtmlEntities(text = "") {
  return String(text)
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&#x27;/gi, "'");
}

function stripHtmlToText(htmlFragment = "") {
  return decodeHtmlEntities(
    String(htmlFragment)
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ")
  )
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractNestedByClass(blockHtml, classPattern) {
  const openRegex = new RegExp(
    `<([a-z0-9:-]+)\\b[^>]*class=["'][^"']*\\b(?:${classPattern})\\b[^"']*["'][^>]*>`,
    "i"
  );
  const openMatch = openRegex.exec(blockHtml);
  if (!openMatch) return "";

  const tagName = openMatch[1].toLowerCase();
  const startPos = openMatch.index + openMatch[0].length;
  const tagTokenRegex = new RegExp(`<(\\/?)${tagName}\\b[^>]*>`, "gi");
  tagTokenRegex.lastIndex = startPos;

  let depth = 1;
  let endPos = blockHtml.length;
  let token;

  while ((token = tagTokenRegex.exec(blockHtml)) !== null) {
    if (token[1] === "/") {
      depth--;
      if (depth === 0) {
        endPos = token.index;
        break;
      }
    } else if (!token[0].endsWith("/>")) {
      depth++;
    }
  }

  return stripHtmlToText(blockHtml.slice(startPos, endPos));
}

function extractCardsFromHtml(html, pageUrl) {
  const sourceHtml = String(html || "");
  const cardStarts = [];
  const startRegex =
    /<([a-z0-9:-]+)\b[^>]*class=["'][^"']*\b(?:event-card|event_card|event-item|events-card)\b[^"']*["'][^>]*>/gi;
  let match;

  while ((match = startRegex.exec(sourceHtml)) !== null) {
    cardStarts.push({
      tagName: match[1].toLowerCase(),
      startIndex: match.index,
      openEndIndex: startRegex.lastIndex
    });
  }

  return cardStarts.map((cardInfo, idx) => {
    const nextStart = cardStarts[idx + 1]?.startIndex ?? sourceHtml.length;
    const blockHtml = sourceHtml.slice(cardInfo.openEndIndex, nextStart);
    const prefixHtml = sourceHtml.slice(
      Math.max(0, cardInfo.startIndex - 2500),
      cardInfo.startIndex
    );

    const headingMatch = blockHtml.match(
      /<h[1-5][^>]*>([\s\S]*?)<\/h[1-5]>/i
    );
    const titleClassMatch = !headingMatch
      ? extractNestedByClass(blockHtml, "event-title|card-title|title")
      : "";

    const title =
      stripHtmlToText(headingMatch?.[1] || "") ||
      titleClassMatch ||
      "Untitled event";

    let date = extractNestedByClass(
      blockHtml,
      "event-card__date|event-date|event_date|date"
    );

    if (!date) {
      const timeMatch = blockHtml.match(/<time[^>]*>([\s\S]*?)<\/time>/i);
      if (timeMatch?.[1]) {
        date = stripHtmlToText(timeMatch[1]);
      } else {
        const plainText = stripHtmlToText(blockHtml);
        const dateGuess = plainText.match(
          /\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2},?\s+\d{4}(?:\s+(?:at\s+)?\d{1,2}:\d{2}\s*[AP]M(?:\s*(?:-|–|to)\s*\d{1,2}:\d{2}\s*[AP]M)?(?:\s*(?:CT|CST|CDT|ET|EST|EDT|MT|MST|MDT|PT|PST|PDT))?)?/i
        );
        if (dateGuess?.[0]) {
          date = dateGuess[0].trim();
        }
      }
    }

    const credit =
      extractNestedByClass(
        blockHtml,
        "event-card__credits|event-credits|ce-credits|credit-text|credits"
      ) || "Not available";

    const venue =
      extractNestedByClass(
        blockHtml,
        "event-card__venue|event-venue|event-location|venue|location"
      ) || "Not available";

    const description =
      extractNestedByClass(
        blockHtml,
        "event-card__description|event-description|event-summary|card-text"
      ) || "Not available";

    const categoryMatch = prefixHtml.match(
      /<[^>]*class=["'][^"']*(?:category-title|event-category-title)[^"']*["'][^>]*>([\s\S]*?)<\/[^>]+>/i
    );
    const category = categoryMatch ? stripHtmlToText(categoryMatch[1]) : "";

    const hrefMatch = blockHtml.match(/<a\b[^>]*href=["']([^"']+)["'][^>]*>/i);
    const imgMatch = blockHtml.match(/<img\b[^>]*src=["']([^"']+)["'][^>]*>/i);

    let registrationUrl = "";
    if (hrefMatch?.[1]) {
      try {
        registrationUrl = new URL(decodeHtmlEntities(hrefMatch[1]), pageUrl).href;
      } catch {
        registrationUrl = decodeHtmlEntities(hrefMatch[1]);
      }
    }

    let imageUrl = "";
    if (imgMatch?.[1]) {
      try {
        imageUrl = new URL(decodeHtmlEntities(imgMatch[1]), pageUrl).href;
      } catch {
        imageUrl = decodeHtmlEntities(imgMatch[1]);
      }
    }

    const pageLocation = [category].filter(Boolean).join(" / ");

    return {
      index: idx + 1,
      title,
      date,
      credit,
      venue,
      description,
      tab: "",
      category,
      accordion: "",
      pageLocation,
      location: pageLocation,
      registrationUrl,
      imageUrl,
      sourceUrl: pageUrl
    };
  });
}

async function scanPageOnVercel(pageUrl) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 15000);

  try {
    const response = await fetch(pageUrl, {
      redirect: "follow",
      signal: controller.signal,
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"
      }
    });

    if (!response.ok) {
      throw new Error(`Target page returned HTTP ${response.status}`);
    }

    const html = await response.text();
    const events = extractCardsFromHtml(html, pageUrl);
    const now = new Date();

    const results = events.map(event => {
      const parsed = parseEventEnd(event.date);
      const isExpired = parsed.endIso
        ? new Date(parsed.endIso) < now
        : false;
      const status = isExpired ? "expired" : "upcoming";
      const reason =
        parsed.reason ||
        (isExpired ? "Event end time has passed" : "Event has not ended yet");

      return {
        ...event,
        eventId: createEventId(event),
        status,
        statusReason: reason,
        findings: reason ? [reason] : [],
        eventEndUtc: parsed.endIso,
        screenshotAvailable: false,
        screenshotUrl: null,
        screenshotError: "Screenshots are not stored in Vercel serverless mode."
      };
    });

    await attachRegistrationLinkChecks(results);

    return {
      pageUrl,
      scannedAt: now.toISOString(),
      total: results.length,
      expired: results.filter(x => x.status === "expired").length,
      upcoming: results.filter(x => x.status === "upcoming").length,
      events: results
    };
  } catch (error) {
    if (error?.name === "AbortError") {
      throw new Error("Fetching the target page timed out on Vercel.");
    }
    throw error;
  } finally {
    clearTimeout(timeoutId);
  }
}

/* =========================================================
   URL VALIDATION
========================================================= */

function validatePageUrl(pageUrl) {
  if (!/^https?:\/\//i.test(pageUrl)) {
    return "Enter a valid page URL beginning with http:// or https://.";
  }

  let parsedUrl;

  try {
    parsedUrl = new URL(pageUrl);
  } catch {
    return "The page URL is not valid.";
  }

  const host = parsedUrl.hostname.toLowerCase();

  const isPrivate =
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "::1" ||
    host === "0.0.0.0" ||
    host.startsWith("127.") ||
    host.startsWith("10.") ||
    host.startsWith("192.168.") ||
    host.startsWith("169.254.") ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host);

  if (isPrivate) {
    return "Scanning local or private network addresses is not allowed.";
  }

  return null;
}

/* =========================================================
   SCREENSHOT CAPTURE AND DATABASE STORAGE (LOCAL / NON-VERCEL)
========================================================= */

async function captureExpiredCardScreenshots(page, events) {
  if (IS_VERCEL) return;

  const totalCards = await page.locator(".event-card").count().catch(() => 0);

  for (const event of events) {
    if (event.status !== "expired") continue;

    event.eventId = createEventId(event);

    try {
      if (event.index < 1 || event.index > totalCards) {
        event.screenshotError = "Card could not be located";
        event.screenshotAvailable = false;
        event.screenshotUrl = null;

        console.error(
          `Screenshot failed for "${event.title}": Card index ${event.index} out of range (${totalCards})`
        );

        continue;
      }

      const card = page.locator(".event-card").nth(event.index - 1);

      await card.evaluate(element => {
        let current = element;

        while (current && current !== document.body) {
          const style = window.getComputedStyle(current);

          if (style.display === "none") {
            current.style.setProperty(
              "display",
              "block",
              "important"
            );
          }

          if (style.visibility === "hidden") {
            current.style.setProperty(
              "visibility",
              "visible",
              "important"
            );
          }

          if (style.contentVisibility === "hidden") {
            current.style.setProperty(
              "content-visibility",
              "visible",
              "important"
            );
          }

          current = current.parentElement;
        }
      });

      await card.scrollIntoViewIfNeeded().catch(() => {});

      const screenshotBuffer = await card.screenshot({
        type: "png",
        animations: "disabled",
        timeout: 15000
      });

      if (!screenshotBuffer || screenshotBuffer.length === 0) {
        throw new Error("Screenshot capture returned an empty image");
      }

      saveScreenshotToDatabase(event, screenshotBuffer);

      console.log(
        `Screenshot saved in database: ${event.title} (${event.eventId})`
      );
    } catch (error) {
      event.screenshotError = error.message;
      event.screenshotAvailable = false;
      event.screenshotUrl = null;

      console.error(
        `Screenshot failed for "${event.title}":`,
        error.message
      );
    }
  }
}

/* =========================================================
   MAIN PAGE SCAN
========================================================= */

async function scanPage(pageUrl) {
  if (IS_VERCEL) {
    return scanPageOnVercel(pageUrl);
  }

  let browser;

  try {
    if (!localPlaywright?.chromium) {
      throw new Error("Local playwright package is not loaded.");
    }

    browser = await localPlaywright.chromium.launch({
      headless: true,
      args: [
        "--disable-blink-features=AutomationControlled",
        "--no-sandbox"
      ]
    });

    const context = await browser.newContext({
      viewport: {
        width: 1280,
        height: 800
      },
      userAgent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      locale: "en-US"
    });

    const page = await context.newPage();
    page.setDefaultTimeout(12000);
    page.setDefaultNavigationTimeout(20000);

    await page.goto(pageUrl, {
      waitUntil: "domcontentloaded",
      timeout: 20000
    });

    await page
      .waitForSelector(".event-card", { timeout: 8000 })
      .catch(() => {});

    await page.waitForTimeout(500);

    await clickVisibleTabCandidates(page);
    await expandAccordions(page);

    await page.waitForTimeout(300);

    const events = await extractCards(page, pageUrl);
    const now = new Date();

    const results = events.map(event => {
      const parsed = parseEventEnd(event.date);

      const isExpired = parsed.endIso
        ? new Date(parsed.endIso) < now
        : false;

      const status = isExpired ? "expired" : "upcoming";
      const reason = parsed.reason || (
        isExpired
          ? "Event end time has passed"
          : "Event has not ended yet"
      );

      return {
        ...event,
        status,
        statusReason: reason,
        findings: reason ? [reason] : [],
        eventEndUtc: parsed.endIso,
        screenshotAvailable: false,
        screenshotUrl: null,
        screenshotError: null
      };
    });

    await attachRegistrationLinkChecks(results);
    cleanupOldScreenshots();
    await captureExpiredCardScreenshots(page, results);

    for (const event of results) {
      if (event.status === "expired") {
        if (!event.eventId) {
          event.eventId = createEventId(event);
        }

        if (!event.screenshotAvailable) {
          const existing = getScreenshotFromDatabase(event.eventId);

          if (existing) {
            event.screenshotUrl =
              `/api/screenshots/${encodeURIComponent(event.eventId)}`;

            event.screenshotAvailable = true;
            event.screenshotCapturedAt = existing.captured_at;
          }
        }
      }
    }

    return {
      pageUrl,
      scannedAt: now.toISOString(),
      total: results.length,
      expired: results.filter(x => x.status === "expired").length,
      upcoming: results.filter(x => x.status === "upcoming").length,
      events: results
    };
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
  }
}

/* =========================================================
   MANUAL SCAN API (BLOCKED ONLY WHILE SCHEDULED SCAN IS RUNNING)
========================================================= */

app.post("/api/scan", async (req, res) => {
  if (scheduledScanRunning) {
    return res.status(409).json({
      error: "A scheduled audit is currently running. Manual scanning will unlock as soon as the automated audit finishes."
    });
  }

  const pageUrl = String(req.body?.url || "").trim();

  const validationError = validatePageUrl(pageUrl);

  if (validationError) {
    return res.status(400).json({
      error: validationError
    });
  }

  try {
    const results = await scanPage(pageUrl);

    return res.json(results);
  } catch (error) {
    console.error("Manual scan failed:", error);

    return res.status(500).json({
      error: "The page could not be scanned. It may block automated browsers or require additional page-specific handling.",
      details: error.message
    });
  }
});

/* =========================================================
   EMAIL PARSING, VERIFICATION & CONFIGURATION
========================================================= */

const EMAIL_SYNTAX_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function normalizeReportFormat(rawFormat) {
  const value = String(rawFormat || "").trim().toLowerCase();
  if (value === "xlsx-tabs" || value === "xlsx-single") {
    return value;
  }
  if (value === "xlsx") {
    return "xlsx-tabs";
  }
  if (value === "csv") {
    return "csv";
  }
  return value;
}

function parseEmailList(rawEmailInput) {
  const items = Array.isArray(rawEmailInput)
    ? rawEmailInput
    : String(rawEmailInput ?? "").split(/[\s,;]+/);

  const seen = new Set();
  const valid = [];
  const invalid = [];

  for (const item of items) {
    const trimmed = String(item || "").trim();
    if (!trimmed) continue;

    const normalized = trimmed.toLowerCase();
    if (!EMAIL_SYNTAX_REGEX.test(normalized)) {
      invalid.push(trimmed);
      continue;
    }

    if (!seen.has(normalized)) {
      seen.add(normalized);
      valid.push(normalized);
    }
  }

  return { valid, invalid };
}

async function verifyEmailAddresses(emails) {
  const verified = [];
  const unverified = [];

  for (const email of emails) {
    const parts = email.split("@");
    if (parts.length !== 2) {
      unverified.push(email);
      continue;
    }

    const domain = parts[1].trim();
    let hasRecords = false;

    try {
      const mxRecords = await Promise.race([
        dns.resolveMx(domain),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("DNS timeout")), 5000)
        )
      ]);
      hasRecords = Array.isArray(mxRecords) && mxRecords.length > 0;
    } catch {
      try {
        const addresses = await Promise.race([
          dns.lookup(domain, { all: true }),
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error("DNS timeout")), 5000)
          )
        ]);
        hasRecords = Array.isArray(addresses) && addresses.length > 0;
      } catch {
        hasRecords = false;
      }
    }

    if (hasRecords) {
      verified.push(email);
    } else {
      unverified.push(email);
    }
  }

  return { verified, unverified };
}

function hasSmtpConfig() {
  return Boolean(
    process.env.SMTP_HOST &&
    process.env.SMTP_USER &&
    process.env.SMTP_PASS
  );
}

function getEmailTransporter() {
  if (!hasSmtpConfig()) {
    throw new Error(
      "Email is not configured. Please add SMTP settings to your environment."
    );
  }

  return nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: String(process.env.SMTP_SECURE).toLowerCase() === "true",
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS
    }
  });
}

/* =========================================================
   SCHEDULE VALIDATION
========================================================= */

function getCronExpression(settings) {
  const [hour, minute] = settings.time.split(":");

  if (settings.frequency === "daily") {
    return `${minute} ${hour} * * *`;
  }

  if (settings.frequency === "weekly") {
    return `${minute} ${hour} * * ${settings.dayOfWeek}`;
  }

  if (settings.frequency === "monthly") {
    return `${minute} ${hour} ${settings.dayOfMonth} * *`;
  }

  throw new Error("Invalid scan frequency.");
}

function validateSchedule(settings) {
  if (!settings || typeof settings !== "object") {
    return "Schedule settings are required.";
  }

  const url = String(settings.url || "").trim();
  const urlError = validatePageUrl(url);

  if (urlError) return urlError;

  const { valid, invalid } = parseEmailList(
    settings.emails ?? settings.email ?? ""
  );

  if (invalid.length > 0) {
    return `Invalid email address(es): ${invalid.join(", ")}.`;
  }

  if (valid.length === 0) {
    return "Enter at least one valid email address for the report.";
  }

  if (!["daily", "weekly", "monthly"].includes(settings.frequency)) {
    return "Choose daily, weekly, or monthly scanning.";
  }

  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(settings.time || "")) {
    return "Enter a valid scan time.";
  }

  if (
    settings.frequency === "weekly" &&
    !["0", "1", "2", "3", "4", "5", "6"].includes(String(settings.dayOfWeek))
  ) {
    return "Choose a valid day of the week.";
  }

  if (
    settings.frequency === "monthly" &&
    (!Number.isInteger(Number(settings.dayOfMonth)) ||
      Number(settings.dayOfMonth) < 1 ||
      Number(settings.dayOfMonth) > 31)
  ) {
    return "Choose a day between 1 and 31 for monthly scanning.";
  }

  const normalizedFormat = normalizeReportFormat(settings.format);
  if (!["csv", "xlsx-tabs", "xlsx-single"].includes(normalizedFormat)) {
    return "Choose CSV, Split Tab Excel, or Single Tab Excel report format.";
  }

  const timezone = String(
    settings.timezone ||
    process.env.SCHEDULE_TIMEZONE ||
    "Asia/Kolkata"
  );

  try {
    new Intl.DateTimeFormat("en-US", {
      timeZone: timezone
    });
  } catch {
    return "The selected time zone is not valid.";
  }

  return null;
}

/* =========================================================
   SCHEDULE STORAGE
========================================================= */

function saveScheduleToFile(settings) {
  if (IS_VERCEL) {
    return;
  }

  fs.writeFileSync(
    SCHEDULE_FILE,
    JSON.stringify(settings, null, 2),
    "utf8"
  );
}

function loadScheduleFromFile() {
  if (IS_VERCEL || !fs.existsSync(SCHEDULE_FILE)) {
    return null;
  }

  try {
    return JSON.parse(
      fs.readFileSync(SCHEDULE_FILE, "utf8")
    );
  } catch (error) {
    console.error(
      "Could not read saved schedule:",
      error.message
    );

    return null;
  }
}

/* =========================================================
   REPORT GENERATION & BRAND-STYLED EXCEL (SPLIT OR SINGLE TAB)
========================================================= */

const BRAND_COLORS = {
  greenPrimary: "FF00573D",
  greenDark: "FF084726",
  greenSoft: "FFEDF4EF",
  greenBorder: "FFC5D1C8",
  zebraRow: "FFF7F9F7",
  white: "FFFFFFFF",
  textDark: "FF303B35",
  textMuted: "FF59645D",
  expiredBg: "FFFBEEEC",
  expiredText: "FF9D3029",
  expiredBorder: "FFE5BDB6",
  upcomingBg: "FFEAF4EC",
  upcomingText: "FF17633D",
  upcomingBorder: "FFC8DDD0"
};

function createReportRows(results) {
  const headers = [
    "Status",
    "Title",
    "Date",
    "Description",
    "Venue",
    "CE Credit",
    "Tab",
    "Category",
    "Accordion",
    "Page Location",
    "Audit Note",
    "Registration URL",
    "Page URL",
    "Event ID",
    "Screenshot URL",
    "Screenshot Status"
  ];

  const rows = results.events.map(event => [
    event.status,
    event.title,
    event.date,
    event.description,
    event.venue,
    event.credit,
    event.tab || "",
    event.category || "",
    event.accordion || "",
    event.pageLocation || event.location || "",
    event.statusReason,
    event.registrationUrl,
    event.sourceUrl,
    event.eventId || "",
    event.screenshotUrl || "",
    event.screenshotAvailable ? "Available" : "Unavailable"
  ]);

  return {
    headers,
    rows
  };
}

function createCsv(headers, rows) {
  const escapeCell = value => {
    const text = String(value ?? "");

    return `"${text.replace(/"/g, '""')}"`;
  };

  return [
    headers.map(escapeCell).join(","),
    ...rows.map(row => row.map(escapeCell).join(","))
  ].join("\r\n");
}

function sanitizeSheetName(rawName, usedNames = new Set()) {
  const cleaned = String(rawName || "General")
    .replace(/[\\/?*[\]:]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 31) || "General";

  let candidate = cleaned;
  let counter = 2;

  while (usedNames.has(candidate.toLowerCase())) {
    const suffix = ` (${counter})`;
    candidate = `${cleaned.slice(0, Math.max(1, 31 - suffix.length))}${suffix}`;
    counter++;
  }

  usedNames.add(candidate.toLowerCase());
  return candidate;
}

function getSplitGroupKey(event) {
  const groupLabel = String(
    event.tab ||
    event.category ||
    event.pageLocation ||
    event.location ||
    "General Events"
  ).trim();

  return groupLabel || "General Events";
}

function populateStyledAuditSheet(worksheet, headers, eventRows, metaInfo = {}) {
  worksheet.views = [{ state: "frozen", ySplit: 5 }];

  worksheet.mergeCells("A1:P1");
  const titleCell = worksheet.getCell("A1");
  titleCell.value = `STANDARD PROCESS · EVENTS CONTENT MONITOR — ${metaInfo.sheetLabel || "EVENT AUDIT"}`;
  titleCell.font = {
    name: "Calibri",
    size: 13,
    bold: true,
    color: { argb: BRAND_COLORS.white }
  };
  titleCell.fill = {
    type: "pattern",
    pattern: "solid",
    fgColor: { argb: BRAND_COLORS.greenDark }
  };
  titleCell.alignment = { vertical: "middle", horizontal: "left", indent: 1 };
  worksheet.getRow(1).height = 28;

  worksheet.mergeCells("A2:P2");
  const subCell = worksheet.getCell("A2");
  subCell.value = `Source: ${metaInfo.pageUrl || ""}   |   Audited: ${metaInfo.scannedAt || ""}   |   Rows: ${eventRows.length}`;
  subCell.font = {
    name: "Calibri",
    size: 10,
    italic: true,
    color: { argb: BRAND_COLORS.greenDark }
  };
  subCell.fill = {
    type: "pattern",
    pattern: "solid",
    fgColor: { argb: BRAND_COLORS.greenSoft }
  };
  subCell.alignment = { vertical: "middle", horizontal: "left", indent: 1 };
  worksheet.getRow(2).height = 21;

  const expiredCount = eventRows.filter(r => String(r[0]).toLowerCase() === "expired").length;
  const upcomingCount = eventRows.filter(r => String(r[0]).toLowerCase() !== "expired").length;

  worksheet.mergeCells("A3:P3");
  const summaryCell = worksheet.getCell("A3");
  summaryCell.value = `Summary — Total: ${eventRows.length}   |   Expired (Highlighted): ${expiredCount}   |   Upcoming: ${upcomingCount}`;
  summaryCell.font = {
    name: "Calibri",
    size: 10,
    bold: true,
    color: { argb: expiredCount > 0 ? BRAND_COLORS.expiredText : BRAND_COLORS.greenPrimary }
  };
  summaryCell.fill = {
    type: "pattern",
    pattern: "solid",
    fgColor: { argb: expiredCount > 0 ? BRAND_COLORS.expiredBg : BRAND_COLORS.upcomingBg }
  };
  summaryCell.alignment = { vertical: "middle", horizontal: "left", indent: 1 };
  worksheet.getRow(3).height = 22;

  worksheet.getRow(4).height = 8;

  const headerRow = worksheet.getRow(5);
  headerRow.height = 26;

  headers.forEach((header, colIdx) => {
    const cell = headerRow.getCell(colIdx + 1);
    cell.value = header;
    cell.font = {
      name: "Calibri",
      size: 11,
      bold: true,
      color: { argb: BRAND_COLORS.white }
    };
    cell.fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: BRAND_COLORS.greenPrimary }
    };
    cell.alignment = {
      vertical: "middle",
      horizontal: colIdx === 0 ? "center" : "left",
      wrapText: true
    };
    cell.border = {
      top: { style: "thin", color: { argb: BRAND_COLORS.greenDark } },
      bottom: { style: "medium", color: { argb: BRAND_COLORS.greenDark } },
      left: { style: "thin", color: { argb: BRAND_COLORS.greenSoft } },
      right: { style: "thin", color: { argb: BRAND_COLORS.greenSoft } }
    };
  });

  eventRows.forEach((rowValues, idx) => {
    const rowNumber = 6 + idx;
    const excelRow = worksheet.getRow(rowNumber);
    const statusLower = String(rowValues[0] || "").toLowerCase();
    const isExpired = statusLower === "expired";
    const isUpcoming = !isExpired;

    let rowFillArgb = idx % 2 === 1 ? BRAND_COLORS.zebraRow : BRAND_COLORS.white;
    let rowBorderColor = BRAND_COLORS.greenBorder;

    if (isExpired) {
      rowFillArgb = BRAND_COLORS.expiredBg;
      rowBorderColor = BRAND_COLORS.expiredBorder;
    }

    rowValues.forEach((val, colIdx) => {
      const cell = excelRow.getCell(colIdx + 1);
      cell.value = val ?? "";

      let fontColor = BRAND_COLORS.textDark;
      let isBold = false;
      let cellFillArgb = rowFillArgb;

      if (colIdx === 0) {
        isBold = true;
        if (isExpired) {
          fontColor = BRAND_COLORS.expiredText;
          cellFillArgb = BRAND_COLORS.expiredBg;
        } else if (isUpcoming) {
          fontColor = BRAND_COLORS.upcomingText;
          cellFillArgb = BRAND_COLORS.upcomingBg;
        }
      } else if (isExpired && (colIdx === 1 || colIdx === 2 || colIdx === 10)) {
        fontColor = BRAND_COLORS.expiredText;
        isBold = colIdx === 1;
      }

      cell.font = {
        name: "Calibri",
        size: 10.5,
        bold: isBold,
        color: { argb: fontColor }
      };

      cell.fill = {
        type: "pattern",
        pattern: "solid",
        fgColor: { argb: cellFillArgb }
      };

      cell.alignment = {
        vertical: "top",
        horizontal: colIdx === 0 ? "center" : "left",
        wrapText: true
      };

      cell.border = {
        top: { style: "thin", color: { argb: rowBorderColor } },
        bottom: { style: "thin", color: { argb: rowBorderColor } },
        left: { style: "thin", color: { argb: rowBorderColor } },
        right: { style: "thin", color: { argb: rowBorderColor } }
      };
    });

    const descLength = String(rowValues[3] || "").length;
    const titleLength = String(rowValues[1] || "").length;
    const maxLen = Math.max(descLength, titleLength * 2);
    excelRow.height = maxLen > 180 ? 48 : maxLen > 90 ? 34 : 24;
  });

  const lastColLetter = "P";
  const lastRowNumber = Math.max(5, 5 + eventRows.length);
  worksheet.autoFilter = `A5:${lastColLetter}${lastRowNumber}`;

  const columnWidths = [13, 30, 24, 42, 24, 18, 18, 20, 20, 26, 28, 32, 32, 18, 30, 16];
  headers.forEach((header, idx) => {
    const col = worksheet.getColumn(idx + 1);
    const maxContentLen = eventRows.reduce((max, r) => {
      const cellStr = String(r[idx] ?? "");
      const firstLine = cellStr.split("\n")[0] || "";
      return Math.max(max, Math.min(48, firstLine.length));
    }, header.length);
    col.width = Math.max(columnWidths[idx] || 18, Math.min(48, maxContentLen + 4));
  });
}

async function createStyledExcelBuffer(results, requestedFormat) {
  const formatMode = normalizeReportFormat(requestedFormat);
  const splitTabs = formatMode !== "xlsx-single";
  const { headers, rows } = createReportRows(results);

  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Standard Process Events Content Monitor";
  workbook.created = new Date(results.scannedAt || Date.now());

  const metaInfo = {
    pageUrl: results.pageUrl,
    scannedAt: results.scannedAt
  };

  if (!splitTabs) {
    const sheet = workbook.addWorksheet("All Events");
    populateStyledAuditSheet(sheet, headers, rows, {
      ...metaInfo,
      sheetLabel: "ALL EVENTS (SINGLE TAB)"
    });
  } else {
    const usedSheetNames = new Set();
    const overviewSheet = workbook.addWorksheet(sanitizeSheetName("Overview", usedSheetNames));
    populateStyledAuditSheet(overviewSheet, headers, rows, {
      ...metaInfo,
      sheetLabel: "OVERVIEW (ALL EVENTS)"
    });

    const groupedMap = new Map();
    results.events.forEach((event, idx) => {
      const key = getSplitGroupKey(event);
      if (!groupedMap.has(key)) {
        groupedMap.set(key, []);
      }
      groupedMap.get(key).push(rows[idx]);
    });

    for (const [groupName, groupRows] of groupedMap.entries()) {
      const tabName = sanitizeSheetName(groupName, usedSheetNames);
      const groupSheet = workbook.addWorksheet(tabName);
      populateStyledAuditSheet(groupSheet, headers, groupRows, {
        ...metaInfo,
        sheetLabel: groupName.toUpperCase()
      });
    }
  }

  const arrayBuffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(arrayBuffer);
}

/* =========================================================
   SCHEDULED EMAIL REPORT
========================================================= */

function escapeHtmlEmail(value = "") {
  return String(value).replace(/[&<>"']/g, char => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#039;"
  }[char]));
}

function formatScheduleCadence(settings) {
  const timeFormatted = DateTime
    .fromFormat(settings.time || "09:00", "HH:mm")
    .toFormat("h:mm a");
  const tz = settings.timezone || "Asia/Kolkata";

  if (settings.frequency === "weekly") {
    const days = [
      "Sunday",
      "Monday",
      "Tuesday",
      "Wednesday",
      "Thursday",
      "Friday",
      "Saturday"
    ];
    const dayName = days[Number(settings.dayOfWeek)] || "Monday";
    return `Weekly (${dayName}) at ${timeFormatted} ${tz}`;
  }

  if (settings.frequency === "monthly") {
    return `Monthly (Day ${settings.dayOfMonth || 1}) at ${timeFormatted} ${tz}`;
  }

  return `Daily at ${timeFormatted} ${tz}`;
}

async function emailScheduledReport(settings, results) {
  const transporter = getEmailTransporter();

  const recipients = Array.isArray(settings.emails) && settings.emails.length
    ? settings.emails
    : parseEmailList(settings.email).valid;

  const { headers, rows } = createReportRows(results);

  const runDt = DateTime.fromISO(results.scannedAt).setZone(settings.timezone);
  const fileStamp = runDt.toFormat("yyyy-MM-dd_HH-mm");
  const completedLabel = runDt.toFormat("MMMM d, yyyy 'at' h:mm a z");
  const cadenceLabel = formatScheduleCadence(settings);

  const normalizedFormat = normalizeReportFormat(settings.format);
  const isCsv = normalizedFormat === "csv";
  const ext = isCsv ? "csv" : "xlsx";
  const formatBadge = normalizedFormat === "csv"
    ? "CSV"
    : normalizedFormat === "xlsx-single"
      ? "XLSX (Single Tab)"
      : "XLSX (Split Tabs)";
  const fileName = `event-audit-${fileStamp}.${ext}`;

  const attachment = isCsv
    ? Buffer.from("\uFEFF" + createCsv(headers, rows), "utf8")
    : await createStyledExcelBuffer(results, normalizedFormat);

  const expiredEvents = Array.isArray(results.events)
    ? results.events.filter(item => item.status === "expired")
    : [];
  const topExpired = expiredEvents.slice(0, 6);

  const expiredPreviewText = topExpired.length
    ? [
        "",
        "EXPIRED EVENTS PREVIEW",
        ...topExpired.map(
          (ev, idx) => `${idx + 1}. ${ev.title || "Untitled event"} — ${ev.date || "Date not listed"}`
        ),
        expiredEvents.length > topExpired.length
          ? `...and ${expiredEvents.length - topExpired.length} more in the attached report.`
          : ""
      ].filter(Boolean)
    : [];

  const expiredPreviewHtml = topExpired.length
    ? `
      <div style="margin-top: 20px;">
        <div style="font-size: 12px; font-weight: 700; letter-spacing: 0.8px; text-transform: uppercase; color: #9D3029; margin-bottom: 8px;">
          Expired Listings Preview (${expiredEvents.length} total)
        </div>
        <ul style="margin: 0; padding-left: 18px; color: #303B35; font-size: 13.5px;">
          ${topExpired.map(ev => `
            <li style="margin-bottom: 6px;">
              <strong>${escapeHtmlEmail(ev.title || "Untitled event")}</strong>
              <span style="color: #59645D;">— ${escapeHtmlEmail(ev.date || "Date not listed")}</span>
            </li>
          `).join("")}
        </ul>
        ${
          expiredEvents.length > topExpired.length
            ? `<p style="margin: 8px 0 0; font-size: 12.5px; color: #59645D;">Showing first ${topExpired.length} of ${expiredEvents.length}. See attachment for the complete list.</p>`
            : ""
        }
      </div>
    `
    : "";

  const subject = results.expired > 0
    ? `Event Audit Summary: ${results.expired} Expired (${results.total} Total) · ${runDt.toFormat("MMM d, yyyy")}`
    : `Event Audit Summary: All Clear (${results.total} Scanned) · ${runDt.toFormat("MMM d, yyyy")}`;

  const textBody = [
    "STANDARD PROCESS — EVENTS CONTENT MONITOR",
    "Scheduled Event Audit Report",
    "------------------------------------------------------------",
    "",
    "Hello Team,",
    "",
    "The scheduled event audit has completed. Below is a summary of the run along with the attached report.",
    "",
    "AUDIT OVERVIEW",
    `• Monitored Page : ${results.pageUrl}`,
    `• Completed On   : ${completedLabel}`,
    `• Schedule       : ${cadenceLabel}`,
    `• Report File    : ${fileName} (${formatBadge})`,
    "",
    "RESULTS BREAKDOWN",
    `• Total Listings : ${results.total}`,
    `• Expired        : ${results.expired}`,
    `• Upcoming       : ${results.upcoming}`,
    ...expiredPreviewText,
    "",
    results.expired > 0
      ? `Recommended Action: Review the ${results.expired} expired event listing(s) in the attached file and verify whether any expired content should be archived or updated.`
      : "Recommended Action: No expired listings were detected during this run.",
    "",
    "Best regards,",
    "Events Content Monitor (Automated Audit System)"
  ].join("\n");

  const htmlBody = `
    <div style="background-color: #F3F6F3; padding: 28px 14px; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif; color: #303B35;">
      <div style="max-width: 640px; margin: 0 auto; background: #FFFFFF; border: 1px solid #D9E2DB; border-radius: 14px; overflow: hidden; box-shadow: 0 8px 24px rgba(20, 50, 35, 0.06);">
        <div style="background: linear-gradient(120deg, #063B2B 0%, #00573D 100%); padding: 22px 26px; color: #FFFFFF;">
          <div style="font-size: 11px; font-weight: 700; letter-spacing: 1.5px; text-transform: uppercase; color: #C4E6B6;">
            Standard Process · Events Content Monitor
          </div>
          <h1 style="margin: 6px 0 4px; font-size: 22px; font-weight: 600; color: #FFFFFF; line-height: 1.25;">
            Scheduled Event Audit Report
          </h1>
          <div style="font-size: 13px; color: #E3EEE6;">
            Completed ${escapeHtmlEmail(completedLabel)}
          </div>
        </div>

        <div style="padding: 24px 26px;">
          <p style="margin: 0 0 12px; font-size: 14.5px; line-height: 1.6;">
            Hello Team,
          </p>
          <p style="margin: 0 0 20px; font-size: 14.5px; line-height: 1.6; color: #46534B;">
            Your scheduled event audit has completed. The summary metrics are shown below, and the full audit dataset is attached as <strong>${escapeHtmlEmail(fileName)}</strong> (${escapeHtmlEmail(formatBadge)}).
          </p>

          <table role="presentation" style="width: 100%; border-collapse: separate; border-spacing: 8px 0; margin: 0 -8px 20px;">
            <tr>
              <td style="width: 33.33%; background: #F7F9F7; border: 1px solid #D9E2DB; border-radius: 10px; padding: 12px 10px; text-align: center;">
                <div style="font-size: 11px; font-weight: 700; text-transform: uppercase; color: #59645D;">Total</div>
                <div style="font-size: 22px; font-weight: 700; color: #084726; margin-top: 2px;">${results.total}</div>
              </td>
              <td style="width: 33.33%; background: #FBEEEC; border: 1px solid #EBCDC8; border-radius: 10px; padding: 12px 10px; text-align: center;">
                <div style="font-size: 11px; font-weight: 700; text-transform: uppercase; color: #9D3029;">Expired</div>
                <div style="font-size: 22px; font-weight: 700; color: #9D3029; margin-top: 2px;">${results.expired}</div>
              </td>
              <td style="width: 33.33%; background: #EAF4EC; border: 1px solid #CDE2D2; border-radius: 10px; padding: 12px 10px; text-align: center;">
                <div style="font-size: 11px; font-weight: 700; text-transform: uppercase; color: #17633D;">Upcoming</div>
                <div style="font-size: 22px; font-weight: 700; color: #17633D; margin-top: 2px;">${results.upcoming}</div>
              </td>
            </tr>
          </table>

          <div style="background: #F7F9F7; border: 1px solid #D9E2DB; border-radius: 10px; padding: 14px 16px; font-size: 13px; color: #46534B;">
            <div style="margin-bottom: 6px;">
              <strong style="color: #084726;">Audited Page:</strong>
              <a href="${escapeHtmlEmail(results.pageUrl)}" style="color: #00573D; text-decoration: none; font-weight: 600;">
                ${escapeHtmlEmail(results.pageUrl)}
              </a>
            </div>
            <div style="margin-bottom: 6px;">
              <strong style="color: #084726;">Schedule Cadence:</strong> ${escapeHtmlEmail(cadenceLabel)}
            </div>
            <div>
              <strong style="color: #084726;">Attached Report:</strong> ${escapeHtmlEmail(fileName)} (${escapeHtmlEmail(formatBadge)})
            </div>
          </div>

          ${expiredPreviewHtml}

          <div style="margin-top: 20px; padding: 12px 14px; border-radius: 8px; border-left: 4px solid ${results.expired > 0 ? "#A9362F" : "#00573D"}; background: ${results.expired > 0 ? "#FFF8F7" : "#F1FAF4"}; font-size: 13px; color: ${results.expired > 0 ? "#9D3029" : "#084726"}; font-weight: 600;">
            ${
              results.expired > 0
                ? `Action Needed: ${results.expired} expired event listing(s) were found. Please review the attached report for full details.`
                : "Status: No expired event listings were detected during this audit."
            }
          </div>
        </div>

        <div style="background: #F7F9F7; border-top: 1px solid #D9E2DB; padding: 14px 26px; font-size: 12px; color: #6B756E;">
          This is an automated report from the <strong>Events Content Monitor</strong>. Replies to this message may not be monitored.
        </div>
      </div>
    </div>
  `;

  const sentRecipients = [];

  for (const recipient of recipients) {
    try {
      await transporter.sendMail({
        from: process.env.EMAIL_FROM || process.env.SMTP_USER,
        to: recipient,
        subject,
        text: textBody,
        html: htmlBody,
        attachments: [{
          filename: fileName,
          content: attachment
        }]
      });
      sentRecipients.push(recipient);
      console.log(`Email report sent successfully to ${recipient}`);
    } catch (err) {
      console.error(`Failed to send email to ${recipient}:`, err.message);
    }
  }

  if (sentRecipients.length === 0) {
    throw new Error("Failed to send email report to all configured recipients.");
  }

  return sentRecipients;
}

/* =========================================================
   SCHEDULED SCAN & CLEANUP CRONS (LOCAL / NON-VERCEL)
========================================================= */

async function runScheduledScan() {
  if (!savedSchedule || scheduledScanRunning) {
    return;
  }

  scheduledScanRunning = true;
  const startedAt = new Date().toISOString();

  latestScheduledScan = {
    startedAt,
    completedAt: null,
    status: "running",
    emailSent: false,
    recipients: Array.isArray(savedSchedule.emails) && savedSchedule.emails.length
      ? savedSchedule.emails
      : parseEmailList(savedSchedule.email).valid,
    schedule: savedSchedule
  };

  await saveMonitorState("latest_scheduled_scan", latestScheduledScan).catch(err =>
    console.error("Failed to save running scan state:", err.message)
  );

  console.log(
    `Scheduled event scan started at ${startedAt} for ${savedSchedule.url} (${savedSchedule.frequency} at ${savedSchedule.time} ${savedSchedule.timezone}).`
  );

  try {
    const results = await scanPage(savedSchedule.url);
    const recipients = await emailScheduledReport(savedSchedule, results);
    const completedAt = new Date().toISOString();

    latestScheduledScan = {
      startedAt,
      completedAt,
      status: "completed",
      emailSent: true,
      recipients,
      summary: {
        total: results.total,
        expired: results.expired,
        upcoming: results.upcoming,
        pageUrl: results.pageUrl
      },
      schedule: savedSchedule
    };

    await saveMonitorState("latest_scheduled_scan", latestScheduledScan).catch(err =>
      console.error("Failed to save completed scan state:", err.message)
    );

    console.log(
      `Scheduled scan completed. ${results.total} cards scanned. Report sent to ${recipients.join(", ")}.`
    );
  } catch (error) {
    latestScheduledScan = {
      startedAt,
      completedAt: new Date().toISOString(),
      status: "failed",
      emailSent: false,
      error: error.message,
      schedule: savedSchedule
    };

    await saveMonitorState("latest_scheduled_scan", latestScheduledScan).catch(err =>
      console.error("Failed to save failed scan state:", err.message)
    );

    console.error(
      "Scheduled scan failed:",
      error.message
    );
  } finally {
    scheduledScanRunning = false;
  }
}

function startScreenshotCleanupCron() {
  if (IS_VERCEL) {
    return;
  }

  if (screenshotCleanupTask) {
    screenshotCleanupTask.stop();
    screenshotCleanupTask = null;
  }

  const tz = process.env.SCHEDULE_TIMEZONE || "Asia/Kolkata";

  if (!cron.validate(SCREENSHOT_CLEANUP_CRON)) {
    console.error(`Invalid SCREENSHOT_CLEANUP_CRON "${SCREENSHOT_CLEANUP_CRON}", skipping cleanup cron.`);
    return;
  }

  screenshotCleanupTask = cron.schedule(
    SCREENSHOT_CLEANUP_CRON,
    () => {
      cleanupOldScreenshots();
    },
    { timezone: tz }
  );

  console.log(`Screenshot retention cleanup scheduled: ${SCREENSHOT_CLEANUP_CRON} (${tz}, ${SCREENSHOT_RETENTION_DAYS}d)`);
}

/* =========================================================
   ACTIVATE SCHEDULE
========================================================= */

function activateSchedule(settings) {
  if (scheduledTask) {
    scheduledTask.stop();
    scheduledTask = null;
  }

  savedSchedule = settings;

  if (!settings || IS_VERCEL) return;

  const expression = getCronExpression(settings);

  if (!cron.validate(expression)) {
    throw new Error(`Invalid cron expression generated: "${expression}"`);
  }

  scheduledTask = cron.schedule(
    expression,
    () => {
      runScheduledScan();
    },
    {
      timezone: settings.timezone
    }
  );

  console.log(
    `Scheduled scan activated: ${expression} (${settings.timezone})`
  );
}

/* =========================================================
   GET CURRENT SCHEDULE & LATEST RUN
========================================================= */

app.get("/api/schedule", async (req, res) => {
  if (!savedSchedule && pgPool) {
    try {
      const stored = await loadMonitorState("saved_schedule");
      if (stored) {
        savedSchedule = stored;
      }
    } catch (err) {
      console.error("Failed to load schedule from Supabase:", err.message);
    }
  }

  if (!savedSchedule) {
    return res.json({
      enabled: false,
      running: scheduledScanRunning,
      schedule: null,
      serverlessNote: IS_VERCEL
        ? "Background cron timers do not run continuously on Vercel serverless."
        : undefined
    });
  }

  return res.json({
    enabled: true,
    running: scheduledScanRunning,
    schedule: savedSchedule,
    serverlessNote: IS_VERCEL
      ? "Schedule persisted in Supabase; background cron timers do not run continuously on Vercel serverless."
      : undefined
  });
});

app.get("/api/schedule/latest", async (req, res) => {
  if (!latestScheduledScan && pgPool) {
    try {
      const storedLatest = await loadMonitorState("latest_scheduled_scan");
      if (storedLatest) {
        latestScheduledScan = storedLatest;
      }
    } catch (err) {
      console.error("Failed to load latest scan from Supabase:", err.message);
    }
  }

  res.json({
    running: scheduledScanRunning,
    latest: latestScheduledScan
  });
});

/* =========================================================
   SAVE OR UPDATE SCHEDULE
========================================================= */

app.post("/api/schedule", async (req, res) => {
  const { valid: validEmails } = parseEmailList(
    req.body?.emails ?? req.body?.email ?? ""
  );

  const settings = {
    url: String(req.body?.url || "").trim(),
    frequency: req.body?.frequency,
    dayOfWeek: String(req.body?.dayOfWeek ?? "1"),
    dayOfMonth: Number(req.body?.dayOfMonth || 1),
    time: req.body?.time,
    email: validEmails.join(", "),
    emails: validEmails,
    format: normalizeReportFormat(req.body?.format),
    timezone: String(
      req.body?.timezone ||
      process.env.SCHEDULE_TIMEZONE ||
      "Asia/Kolkata"
    )
  };

  const validationError = validateSchedule(settings);

  if (validationError) {
    return res.status(400).json({
      error: validationError
    });
  }

  try {
    const { unverified } = await verifyEmailAddresses(settings.emails);

    if (unverified.length > 0) {
      return res.status(400).json({
        error: `Could not verify email domain(s) for: ${unverified.join(", ")}. Please check the address(es).`
      });
    }

    getCronExpression(settings);

    saveScheduleToFile(settings);
    activateSchedule(settings);
    await saveMonitorState("saved_schedule", settings).catch(err =>
      console.error("Failed to persist schedule to Supabase:", err.message)
    );

    const smtpWarning = !hasSmtpConfig()
      ? " Note: SMTP settings are missing, so scheduled emails will not send until configured."
      : "";
    const vercelNote = IS_VERCEL
      ? " Note: Schedule saved to Supabase; background cron timers do not run continuously on Vercel serverless."
      : "";

    return res.json({
      success: true,
      running: scheduledScanRunning,
      message: `Your scheduled scan has been saved.${smtpWarning}${vercelNote}`,
      schedule: savedSchedule
    });
  } catch (error) {
    return res.status(400).json({
      error: error.message
    });
  }
});

/* =========================================================
   DISABLE SCHEDULE
========================================================= */

app.delete("/api/schedule", async (req, res) => {
  if (scheduledTask) {
    scheduledTask.stop();
    scheduledTask = null;
  }

  savedSchedule = null;

  if (!IS_VERCEL && fs.existsSync(SCHEDULE_FILE)) {
    fs.unlinkSync(SCHEDULE_FILE);
  }

  await deleteMonitorState("saved_schedule").catch(err =>
    console.error("Failed to delete schedule from Supabase:", err.message)
  );

  return res.json({
    success: true,
    running: scheduledScanRunning,
    message: "Scheduled scanning has been disabled."
  });
});

/* =========================================================
   RESTORE SCHEDULE WHEN SERVER STARTS (LOCAL / NON-VERCEL)
========================================================= */

async function restoreSavedSchedule() {
  if (IS_VERCEL) return;

  const rawSettings = loadScheduleFromFile();

  if (!rawSettings) return;

  const { valid: validEmails } = parseEmailList(
    rawSettings.emails ?? rawSettings.email ?? ""
  );

  const settings = {
    ...rawSettings,
    email: validEmails.join(", "),
    emails: validEmails,
    format: normalizeReportFormat(rawSettings.format)
  };

  const validationError = validateSchedule(settings);

  if (validationError) {
    console.error(
      "Saved schedule could not be restored:",
      validationError
    );

    return;
  }

  try {
    const { unverified } = await verifyEmailAddresses(settings.emails);
    if (unverified.length > 0) {
      console.warn(
        `Warning: Unverified email domain(s) in saved schedule: ${unverified.join(", ")}`
      );
    }

    getCronExpression(settings);
    activateSchedule(settings);

    if (!hasSmtpConfig()) {
      console.warn(
        "Warning: SMTP settings are missing in .env. Scheduled scans will run, but emailing reports will fail until SMTP is configured."
      );
    }

    console.log("Previously saved schedule restored.");
  } catch (error) {
    console.error(
      "Could not restore scheduled scanning:",
      error.message
    );
  }
}

startScreenshotCleanupCron();
restoreSavedSchedule().catch(err => {
  console.error("Schedule restore error:", err.message);
});

/* =========================================================
   EXPRESS ERROR HANDLER
========================================================= */

app.use((err, req, res, next) => {
  console.error("Unhandled Express error:", err);
  if (res.headersSent) {
    return next(err);
  }
  return res.status(500).json({
    error: "Internal Server Error",
    details: err?.message || "Unexpected server error"
  });
});

/* =========================================================
   SERVER START
========================================================= */

let server = null;

if (!IS_VERCEL) {
  server = app.listen(PORT, () => {
    console.log(
      `Event Audit Tool running at http://localhost:${PORT}`
    );

    console.log(
      `Screenshot database: ${DATABASE_FILE}`
    );
  });
} else {
  console.log("Event Audit Tool initialized on Vercel");
}

module.exports = app;

/* =========================================================
   CLEAN SHUTDOWN
========================================================= */

function shutdown() {
  console.log("Shutting down Event Audit Tool...");

  if (scheduledTask) {
    scheduledTask.stop();
    scheduledTask = null;
  }

  if (screenshotCleanupTask) {
    screenshotCleanupTask.stop();
    screenshotCleanupTask = null;
  }

  if (pgPool) {
    pgPool.end().catch(() => {});
  }

  if (!server) {
    try {
      if (db) {
        db.close();
        console.log("SQLite database connection closed.");
      }
    } catch (error) {
      console.error(
        "Database shutdown error:",
        error.message
      );
    }
    if (!IS_VERCEL) {
      process.exit(0);
    }
    return;
  }

  server.close(() => {
    try {
      if (db) {
        db.close();
        console.log("SQLite database connection closed.");
      }
    } catch (error) {
      console.error(
        "Database shutdown error:",
        error.message
      );
    }

    process.exit(0);
  });
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);