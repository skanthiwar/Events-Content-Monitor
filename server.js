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

// Ask search engines not to index any part of this internal tool.
app.use((req, res, next) => {
  res.set("X-Robots-Tag", "noindex, nofollow");
  next();
});

// Browser-side protections: no framing (clickjacking), no content sniffing,
// no referrer leaks, HTTPS only, and a content policy that only allows this
// site's own scripts, styles and images.
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'"
].join("; ");

app.use((req, res, next) => {
  res.set({
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Content-Security-Policy": CONTENT_SECURITY_POLICY
  });
  if (isSecureRequest(req)) {
    res.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  next();
});

// Cross-site request protection: a browser that sends an Origin header with a
// changing request (POST/PUT/PATCH/DELETE) must be coming from this same site.
// Requests without an Origin header (the scheduler, scripts) are unaffected.
app.use((req, res, next) => {
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) return next();
  const origin = String(req.headers.origin || "");
  if (!origin || origin === "null") return next();
  let originHost = "";
  try {
    originHost = new URL(origin).host;
  } catch {
    originHost = "";
  }
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || "").split(",")[0].trim();
  if (originHost && originHost === host) return next();
  return res.status(403).json({ error: "Request blocked: it did not come from this site." });
});

const jsonDefault = express.json({ limit: "1mb" });
const jsonExport = express.json({ limit: "4mb" });
app.use((req, res, next) => (req.path === "/api/export" ? jsonExport : jsonDefault)(req, res, next));

/* =========================================================
   LOGIN PROTECTION (shared team password)
   Turned on by setting APP_PASSWORD. Every /api/ route except the ones
   listed in PUBLIC_API_PATHS needs a signed session cookie. On Vercel the
   page files are served directly by Vercel, so the page itself checks
   /api/session and sends signed-out visitors to /login.
========================================================= */

const APP_PASSWORD = String(process.env.APP_PASSWORD || "");
// Shown (read-only) on the sign-in page; only the password is checked.
const APP_USER_ID = String(process.env.APP_USER_ID || "swapnilk").trim() || "swapnilk";
const AUTH_ENABLED = APP_PASSWORD.length > 0;
const SESSION_COOKIE = "ecm_session";
const SESSION_TTL_MS = Math.max(1, Number(process.env.SESSION_TTL_HOURS || 168)) * 60 * 60 * 1000;
// Changing APP_PASSWORD (or SESSION_SECRET) signs everyone out.
const SESSION_KEY = crypto
  .createHash("sha256")
  .update(`ecm-session|${APP_PASSWORD}|${process.env.SESSION_SECRET || process.env.CRON_SECRET || ""}`)
  .digest();
const LOGIN_WINDOW_MS = 5 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 10;
const loginAttempts = new Map();

const PUBLIC_API_PATHS = new Set(["/api/login", "/api/logout", "/api/session", "/api/health"]);

function signSession(expiresAt) {
  const signature = crypto.createHmac("sha256", SESSION_KEY).update(String(expiresAt)).digest("base64url");
  return `${expiresAt}.${signature}`;
}

function readCookie(req, name) {
  const header = String(req.headers.cookie || "");
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) {
      try {
        return decodeURIComponent(part.slice(index + 1).trim());
      } catch {
        return "";
      }
    }
  }
  return "";
}

function hasValidSession(req) {
  if (!AUTH_ENABLED) return true;
  const [expiresRaw, signature] = readCookie(req, SESSION_COOKIE).split(".");
  const expiresAt = Number(expiresRaw);
  if (!signature || !Number.isFinite(expiresAt) || expiresAt < Date.now()) return false;
  const expected = Buffer.from(signSession(expiresAt).split(".")[1]);
  const given = Buffer.from(signature);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

function isSecureRequest(req) {
  return req.secure || String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim() === "https";
}

function setSessionCookie(req, res, value, maxAgeMs) {
  const parts = [
    `${SESSION_COOKIE}=${encodeURIComponent(value)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.max(0, Math.floor(maxAgeMs / 1000))}`
  ];
  if (isSecureRequest(req)) parts.push("Secure");
  res.setHeader("Set-Cookie", parts.join("; "));
}

function getClientIp(req) {
  return String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() ||
    req.socket?.remoteAddress ||
    "unknown";
}

/*
 * Wrong-password limiter. The count is kept in memory and, when a database is
 * used (Vercel), also in monitor_state, so a guesser cannot get a fresh
 * allowance just because a new serverless instance answers. If the database
 * cannot be reached the in-memory count still applies.
 */
function throttleStateKey(key) {
  return `login_fail_${crypto.createHash("sha256").update(String(key)).digest("hex").slice(0, 32)}`;
}

async function throttleLoad(key) {
  const now = Date.now();
  let attempts = loginAttempts.get(key);
  if (pgPool) {
    try {
      const stored = await loadMonitorState(throttleStateKey(key));
      if (stored && Number(stored.resetAt) > now && Number(stored.count) > (attempts?.count || 0)) {
        attempts = { count: Number(stored.count), resetAt: Number(stored.resetAt) };
      }
    } catch (err) {
      console.warn("Login limiter: database not reachable, using memory only:", err.message);
    }
  }
  if (!attempts || attempts.resetAt < now) {
    attempts = { count: 0, resetAt: now + LOGIN_WINDOW_MS };
  }
  loginAttempts.set(key, attempts);
  return attempts;
}

async function throttleFail(key, attempts, what) {
  attempts.count += 1;
  loginAttempts.set(key, attempts);
  console.warn(`Security: wrong ${what} password (attempt ${attempts.count} of ${LOGIN_MAX_ATTEMPTS}).`);
  if (pgPool) {
    try {
      await saveMonitorState(throttleStateKey(key), { count: attempts.count, resetAt: attempts.resetAt });
    } catch (err) {
      console.warn("Login limiter: could not save the count:", err.message);
    }
  }
}

async function throttleClear(key) {
  loginAttempts.delete(key);
  if (pgPool) {
    try {
      await deleteMonitorState(throttleStateKey(key));
    } catch {
      // not important: the stored count expires on its own
    }
  }
}

/*
 * Optional two-step sign-in (authenticator app code, RFC 6238).
 * Switched on per login by setting a secret key:
 *   APP_TOTP_SECRET   - team sign-in
 *   ADMIN_TOTP_SECRET - admin sign-in
 * Create a key with:  node scripts/totp-secret.js
 * With no key set, sign-in works exactly as before.
 */
function cleanTotpSecret(value) {
  return String(value || "").toUpperCase().replace(/[^A-Z2-7]/g, "");
}

const APP_TOTP_SECRET = cleanTotpSecret(process.env.APP_TOTP_SECRET);
const ADMIN_TOTP_SECRET = cleanTotpSecret(process.env.ADMIN_TOTP_SECRET);
const lastTotpStep = new Map();

function base32Decode(text) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const char of text) {
    value = (value << 5) | alphabet.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

function totpCode(secretBytes, step) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hmac = crypto.createHmac("sha1", secretBytes).update(counter).digest();
  const offset = hmac[hmac.length - 1] & 15;
  const binary = hmac.readUInt32BE(offset) & 0x7fffffff;
  return String(binary % 1000000).padStart(6, "0");
}

// True when the code is right for now (one step either side allowed for clock
// drift). A code that was already used once is refused, so it cannot be replayed.
function verifyTotp(secret, scope, rawCode) {
  const code = String(rawCode || "").replace(/\s/g, "");
  if (!/^\d{6}$/.test(code)) return false;
  const secretBytes = base32Decode(secret);
  const nowStep = Math.floor(Date.now() / 30000);
  for (const step of [nowStep - 1, nowStep, nowStep + 1]) {
    const expected = Buffer.from(totpCode(secretBytes, step));
    if (crypto.timingSafeEqual(expected, Buffer.from(code))) {
      if (step <= (lastTotpStep.get(scope) || 0)) return false;
      lastTotpStep.set(scope, step);
      return true;
    }
  }
  return false;
}

app.post("/api/login", async (req, res) => {
  res.set("Cache-Control", "no-store");
  if (!AUTH_ENABLED) {
    return res.json({ success: true, authEnabled: false });
  }

  const ip = getClientIp(req);
  const now = Date.now();
  const attempts = await throttleLoad(ip);

  if (attempts.count >= LOGIN_MAX_ATTEMPTS) {
    return res.status(429).json({
      error: "Too many sign-in attempts. Please wait 5 minutes and try again."
    });
  }

  // Compare fixed-length hashes so the check takes the same time for any input.
  const given = crypto.createHash("sha256").update(String(req.body?.password || "")).digest();
  const expected = crypto.createHash("sha256").update(APP_PASSWORD).digest();

  if (!crypto.timingSafeEqual(given, expected)) {
    await throttleFail(ip, attempts, "team");
    return res.status(401).json({ error: "Incorrect password. Please try again." });
  }

  if (APP_TOTP_SECRET) {
    if (!String(req.body?.code || "").trim()) {
      return res.status(401).json({ error: "Enter the 6-digit code from your authenticator app.", needsCode: true });
    }
    if (!verifyTotp(APP_TOTP_SECRET, "team", req.body.code)) {
      await throttleFail(ip, attempts, "team code");
      return res.status(401).json({ error: "Incorrect or expired code. Try the next code.", needsCode: true });
    }
  }

  await throttleClear(ip);
  setSessionCookie(req, res, signSession(now + SESSION_TTL_MS), SESSION_TTL_MS);
  return res.json({ success: true });
});

app.post("/api/logout", (req, res) => {
  setSessionCookie(req, res, "", 0);
  res.set("Cache-Control", "no-store");
  res.json({ success: true });
});

app.get("/api/session", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ authEnabled: AUTH_ENABLED, authenticated: hasValidSession(req), userId: APP_USER_ID });
});

// Clean sign-in address (/login). On Vercel, "cleanUrls" in vercel.json does
// the same for the static file.
app.get("/login", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.sendFile(path.join(__dirname, "public", "login.html"));
});

app.get("/login.html", (req, res) => {
  const query = req.originalUrl.includes("?") ? req.originalUrl.slice(req.originalUrl.indexOf("?")) : "";
  res.redirect(308, `/login${query}`);
});

app.use("/api", (req, res, next) => {
  const fullPath = `/api${req.path}`;
  if (
    !AUTH_ENABLED ||
    PUBLIC_API_PATHS.has(fullPath) ||
    // The scheduler trigger has its own CRON_SECRET check.
    fullPath.startsWith("/api/cron/") ||
    hasValidSession(req)
  ) {
    return next();
  }

  res.set("Cache-Control", "no-store");
  return res.status(401).json({
    error: "Please sign in to continue.",
    authRequired: true
  });
});

// The branded dashboard is sent only to signed-in users. Everyone else,
// including link scanners, gets the plain sign-in page. Showing a company's
// branding next to a password form on a vercel.app address is what made
// Google Safe Browsing flag the site as phishing.
const DASHBOARD_FILE = path.join(__dirname, "views", "index.html");

function sendDashboard(req, res) {
  res.set("Cache-Control", "no-store");
  if (!hasValidSession(req)) {
    const target = req.originalUrl.replace(/^\/index\.html/, "/");
    const next = target === "/" ? "" : `?next=${encodeURIComponent(target)}`;
    return res.redirect(302, `/login${next}`);
  }
  return res.sendFile(DASHBOARD_FILE);
}

app.get(["/", "/index.html"], sendDashboard);

app.use(express.static(path.join(__dirname, "public")));

// Logos and other brand files are for signed-in users only.
app.use("/assets", (req, res, next) => {
  if (hasValidSession(req)) return next();
  res.set("Cache-Control", "no-store");
  return res.status(401).end();
});
app.use("/assets", express.static(path.join(__dirname, "assets")));

// Neutral favicon request (the dashboard sets its own icon after sign-in).
app.get("/favicon.ico", (req, res) => {
  res.status(204).end();
});

/* =========================================================
   SUPABASE POSTGRES STATE STORAGE (monitor_state)
========================================================= */

// SUPABASE_DB_URL is preferred. The Supabase <-> Vercel integration creates
// POSTGRES_URL instead, so accept that (and DATABASE_URL) as well.
const DB_URL_ENV_NAMES = ["SUPABASE_DB_URL", "POSTGRES_URL", "DATABASE_URL"];
const DB_URL_ENV_NAME = DB_URL_ENV_NAMES.find(name => String(process.env[name] || "").trim()) || null;
// A local server is for testing: it keeps its schedule, audits and history
// in data/event-audit.db and never touches the live database, even when
// .env has the live connection string. Set USE_LIVE_DB=true to connect a
// local server to the live database on purpose. Vercel always uses it.
const USE_LIVE_DB = IS_VERCEL || /^(1|true|yes)$/i.test(String(process.env.USE_LIVE_DB || "").trim());
const LIVE_DB_IGNORED = Boolean(DB_URL_ENV_NAME) && !USE_LIVE_DB;
const SUPABASE_DB_URL = DB_URL_ENV_NAME && USE_LIVE_DB ? process.env[DB_URL_ENV_NAME].trim() : "";

if (LIVE_DB_IGNORED) {
  console.log(
    `Local test mode: ${DB_URL_ENV_NAME} is set but not used, so schedules and audits stay on this computer (data/event-audit.db). Set USE_LIVE_DB=true in .env to use the live database.`
  );
} else if (SUPABASE_DB_URL && !IS_VERCEL) {
  console.log("USE_LIVE_DB=true: this local server is using the LIVE database. Saving a schedule here changes the live schedule.");
}

/**
 * pg lets "sslmode=..." in the URL override the `ssl` option below, which
 * turns on strict certificate checking and fails against Supabase with
 * "self-signed certificate in certificate chain". Strip the SSL query
 * parameters (and Supabase's "supa" pooler hint) so our ssl option applies.
 */
function normalizeDbUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    for (const param of ["sslmode", "sslcert", "sslkey", "sslrootcert", "uselibpqcompat", "supa"]) {
      url.searchParams.delete(param);
    }
    return url.toString();
  } catch {
    return rawUrl;
  }
}

let pgPool = null;
let supabaseSchemaReady = false;

if (SUPABASE_DB_URL) {
  pgPool = new Pool({
    connectionString: normalizeDbUrl(SUPABASE_DB_URL),
    // Fluid compute runs several requests in one instance (status polls,
    // the trigger, the audit itself), so allow a few connections.
    max: IS_VERCEL ? 3 : 5,
    idleTimeoutMillis: IS_VERCEL ? 5000 : 10000,
    connectionTimeoutMillis: 10000,
    ssl: { rejectUnauthorized: false }
  });

  // A pool error on an idle client must not crash the function.
  pgPool.on("error", error => {
    console.error("Postgres pool error (idle client):", error.message);
  });

  if (IS_VERCEL) {
    // Vercel freezes the instance between requests; without this, idle
    // connections go stale and the next query fails with
    // "Connection terminated due to connection timeout".
    try {
      const { attachDatabasePool } = require("@vercel/functions");
      attachDatabasePool(pgPool);
    } catch (error) {
      console.error("attachDatabasePool unavailable:", error.message);
    }
  }
}

const TRANSIENT_DB_ERROR =
  /connection terminated|connection timeout|timeout exceeded when trying to connect|ECONNRESET|ETIMEDOUT|EPIPE|server closed the connection|Client has encountered a connection error/i;

/**
 * Runs a query on the pool, retrying once if the connection dropped
 * (common on serverless after the instance was frozen).
 */
async function dbQuery(text, params) {
  try {
    return await pgPool.query(text, params);
  } catch (error) {
    if (!TRANSIENT_DB_ERROR.test(String(error?.message || ""))) throw error;
    console.warn("Retrying database query after transient error:", error.message);
    await new Promise(resolve => setTimeout(resolve, 300));
    return pgPool.query(text, params);
  }
}

async function initSupabaseSchema() {
  if (!pgPool || supabaseSchemaReady) return;
  await dbQuery(`
    CREATE TABLE IF NOT EXISTS monitor_state (
      state_key TEXT PRIMARY KEY,
      payload JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS event_screenshots (
      event_id TEXT PRIMARY KEY,
      event_title TEXT,
      source_url TEXT,
      screenshot BYTEA NOT NULL,
      mime_type TEXT NOT NULL DEFAULT 'image/png',
      captured_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_event_screenshots_captured_at
    ON event_screenshots(captured_at);

    CREATE TABLE IF NOT EXISTS audit_runs (
      id BIGSERIAL PRIMARY KEY,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      scanned_at TIMESTAMPTZ,
      kind TEXT NOT NULL,
      page_url TEXT,
      total INTEGER NOT NULL DEFAULT 0,
      expired INTEGER NOT NULL DEFAULT 0,
      upcoming INTEGER NOT NULL DEFAULT 0,
      link_issues INTEGER NOT NULL DEFAULT 0,
      changes JSONB,
      results JSONB NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_audit_runs_page_created
    ON audit_runs(page_url, created_at DESC);

    -- Permanent activity log for the admin dashboard (audit history above
    -- keeps only the latest audits; this keeps one small row per event).
    CREATE TABLE IF NOT EXISTS activity_log (
      id BIGSERIAL PRIMARY KEY,
      at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      event TEXT NOT NULL,
      data JSONB
    );

    CREATE INDEX IF NOT EXISTS idx_activity_log_at
    ON activity_log(at);
  `);
  supabaseSchemaReady = true;
}

/**
 * Atomically claims a scheduled run so that two overlapping cron pings
 * can never start the same scheduled scan twice.
 * Returns true only for the caller that won the claim.
 */
async function claimScheduledOccurrence(occurrenceIso) {
  if (!pgPool) return true;
  await initSupabaseSchema();
  const result = await dbQuery(
    `
      INSERT INTO monitor_state (state_key, payload, updated_at)
      VALUES ('scheduled_scan_claim', $1::jsonb, NOW())
      ON CONFLICT (state_key)
      DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()
      WHERE monitor_state.payload->>'occurrence'
        IS DISTINCT FROM EXCLUDED.payload->>'occurrence'
      RETURNING state_key
    `,
    [JSON.stringify({ occurrence: occurrenceIso, claimedAt: new Date().toISOString() })]
  );
  return result.rowCount > 0;
}

async function saveMonitorState(stateKey, payload) {
  if (!pgPool || !stateKey) return;
  await initSupabaseSchema();
  await dbQuery(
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
  const res = await dbQuery(
    `SELECT payload FROM monitor_state WHERE state_key = $1`,
    [stateKey]
  );
  return res.rows[0]?.payload ?? null;
}

async function deleteMonitorState(stateKey) {
  if (!pgPool || !stateKey) return;
  await initSupabaseSchema();
  await dbQuery(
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

      CREATE TABLE IF NOT EXISTS audit_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at TEXT NOT NULL,
        scanned_at TEXT,
        kind TEXT NOT NULL,
        page_url TEXT,
        total INTEGER NOT NULL DEFAULT 0,
        expired INTEGER NOT NULL DEFAULT 0,
        upcoming INTEGER NOT NULL DEFAULT 0,
        link_issues INTEGER NOT NULL DEFAULT 0,
        changes TEXT,
        results TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_audit_runs_page_created
      ON audit_runs(page_url, created_at);

      CREATE TABLE IF NOT EXISTS activity_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at TEXT NOT NULL,
        event TEXT NOT NULL,
        data TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_activity_log_at
      ON activity_log(at);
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

// On Vercel the filesystem is temporary, so screenshots live in Supabase.
const USE_PG_SCREENSHOTS = IS_VERCEL;

async function cleanupOldScreenshots() {
  if (USE_PG_SCREENSHOTS) {
    if (!pgPool) return;
    try {
      await initSupabaseSchema();
      const result = await dbQuery(
        `DELETE FROM event_screenshots WHERE captured_at < NOW() - make_interval(days => $1)`,
        [SCREENSHOT_RETENTION_DAYS]
      );
      if (result.rowCount > 0) {
        console.log(
          `Screenshot cleanup (${SCREENSHOT_RETENTION_DAYS}d retention): removed ${result.rowCount} Supabase row(s).`
        );
      }
    } catch (error) {
      console.error("Supabase screenshot cleanup failed:", error.message);
    }
    return;
  }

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

// Locally clean up once at start-up. On Vercel this would run on every cold
// start and compete with the request for a database connection; there the
// clean-up runs as part of each audit instead.
if (!IS_VERCEL) {
  cleanupOldScreenshots();
}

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

async function saveScreenshotToDatabase(event, screenshotBuffer) {
  if (!event.eventId || !Buffer.isBuffer(screenshotBuffer)) {
    throw new Error("Invalid screenshot data.");
  }

  const capturedAt = new Date().toISOString();

  if (USE_PG_SCREENSHOTS) {
    if (!pgPool) {
      throw new Error("SUPABASE_DB_URL is not configured, so screenshots cannot be stored on Vercel.");
    }
    await initSupabaseSchema();
    await dbQuery(
      `
        INSERT INTO event_screenshots
          (event_id, event_title, source_url, screenshot, mime_type, captured_at)
        VALUES ($1, $2, $3, $4, 'image/png', $5)
        ON CONFLICT (event_id) DO UPDATE SET
          event_title = EXCLUDED.event_title,
          source_url = EXCLUDED.source_url,
          screenshot = EXCLUDED.screenshot,
          mime_type = EXCLUDED.mime_type,
          captured_at = EXCLUDED.captured_at
      `,
      [
        event.eventId,
        event.title || "Untitled event",
        event.sourceUrl || "",
        screenshotBuffer,
        capturedAt
      ]
    );
  } else if (saveScreenshotStatement) {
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

async function getScreenshotFromDatabase(eventId) {
  if (USE_PG_SCREENSHOTS) {
    if (!pgPool) return null;
    await initSupabaseSchema();
    const result = await dbQuery(
      `SELECT screenshot, mime_type, event_title, captured_at
       FROM event_screenshots WHERE event_id = $1`,
      [eventId]
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      ...row,
      captured_at: new Date(row.captured_at).toISOString()
    };
  }

  if (!getScreenshotStatement) return null;
  return getScreenshotStatement.get(eventId);
}

/**
 * Returns a Map of eventId -> captured_at for screenshots that already exist.
 * Used so that expired cards keep their earlier screenshot if a new capture fails.
 */
async function findExistingScreenshots(eventIds) {
  const found = new Map();
  if (!eventIds.length) return found;

  if (USE_PG_SCREENSHOTS) {
    if (!pgPool) return found;
    await initSupabaseSchema();
    const result = await dbQuery(
      `SELECT event_id, captured_at FROM event_screenshots WHERE event_id = ANY($1::text[])`,
      [eventIds]
    );
    for (const row of result.rows) {
      found.set(row.event_id, new Date(row.captured_at).toISOString());
    }
    return found;
  }

  if (!getScreenshotStatement) return found;
  for (const eventId of eventIds) {
    const existing = getScreenshotStatement.get(eventId);
    if (existing) found.set(eventId, existing.captured_at);
  }
  return found;
}

/* =========================================================
   SCREENSHOT API
========================================================= */

app.get("/api/screenshots/:eventId", async (req, res) => {
  const eventId = String(req.params.eventId || "").trim();

  if (!/^[a-f0-9]{64}$/i.test(eventId)) {
    return res.status(400).json({
      error: "Invalid screenshot ID."
    });
  }

  try {
    const screenshot = await getScreenshotFromDatabase(eventId.toLowerCase());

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

// Splits multi-day ranges such as
// "Saturday, February 20, 2027 8:30 AM - 5:30PM to Sunday, February 21, 2027 8:30AM - 12:30 PM"
// so the event end is taken from the LAST day.
const MULTI_DAY_SPLIT_REGEX =
  /\s+(?:to|through|thru|-|–|—)\s+(?=(?:(?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day\b|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2}\b))/i;

function parseEventEnd(rawDateText) {
  if (!rawDateText) {
    return {
      status: "parsed",
      reason: "Date is missing (defaulted to upcoming)",
      endIso: null
    };
  }

  const segments = String(rawDateText).split(MULTI_DAY_SPLIT_REGEX);
  const lastSegment = segments[segments.length - 1].trim();
  // A time zone written once at the very end applies to the whole range.
  const dateText = segments.length > 1 && !/\b(CT|CST|CDT|ET|EST|EDT|MT|MST|MDT|PT|PST|PDT)\b/i.test(lastSegment)
    ? `${lastSegment} ${(String(rawDateText).match(/\b(CT|CST|CDT|ET|EST|EDT|MT|MST|MDT|PT|PST|PDT)\b/i) || [""])[0]}`.trim()
    : lastSegment;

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

  // Normalise "5:30PM" / "5:30  pm" to "5:30 PM" so Luxon's "h:mm a" accepts it.
  const endTime = rangeMatch
    ? rangeMatch[2].replace(/\s*([AP]M)$/i, " $1").trim().toUpperCase()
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

  // Follows redirects one by one so a bot-protection waiting room (which
  // redirects automated visitors in a loop) is recognised instead of timing out.
  const requestOnce = async method => {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), LINK_CHECK_TIMEOUT_MS);
    let currentUrl = parsed.href;
    const visited = new Set();
    try {
      for (let hop = 0; hop <= LINK_CHECK_MAX_REDIRECTS; hop++) {
        const response = await fetch(currentUrl, {
          method,
          redirect: "manual",
          signal: controller.signal,
          headers: LINK_CHECK_HEADERS
        });
        // We only need the status and headers; release the connection straight away.
        await response.body?.cancel().catch(() => {});

        const location = response.headers.get("location");
        if (response.status >= 300 && response.status < 400 && location) {
          const nextUrl = new URL(location, currentUrl).href;
          if (WAITING_ROOM_URL_PATTERN.test(nextUrl)) {
            return { status: response.status, protection: "a virtual waiting room (Queue-it)" };
          }
          if (visited.has(nextUrl)) {
            return { status: response.status, loop: true };
          }
          visited.add(currentUrl);
          currentUrl = nextUrl;
          continue;
        }

        return {
          status: response.status,
          protection: detectBotProtection(response.status, response.headers)
        };
      }
      return { status: 310, loop: true };
    } finally {
      clearTimeout(timeoutId);
    }
  };

  try {
    let result = await requestOnce("HEAD");

    // Many registration platforms (GoToWebinar, Cvent, ...) reject HEAD or
    // rate-limit it. Confirm with a normal GET before reporting a problem.
    if (result.status >= 400 || result.loop) {
      result = await requestOnce("GET");
    }

    if ([429, 503].includes(result.status) && !result.protection) {
      await new Promise(resolve => setTimeout(resolve, 1500));
      result = await requestOnce("GET");
    }

    // The site blocks automated visitors (verified: these links open fine in
    // a real browser). Report "not checked", not a broken link.
    if (result.protection) {
      return {
        ok: null,
        finding: null,
        note: `Not checked automatically: this site uses ${result.protection} that blocks automated visitors. Open the link in a browser to confirm it.`
      };
    }

    if (result.loop) {
      return {
        ok: false,
        finding: `Registration link redirects in a loop and never reaches a page: ${parsed.href}`
      };
    }

    if (result.status >= 400) {
      return {
        ok: false,
        finding: `Registration link returned HTTP ${result.status}: ${parsed.href}`
      };
    }

    return { ok: true, finding: null };
  } catch (error) {
    const reason =
      error?.name === "AbortError"
        ? "request timed out"
        : (error?.cause?.code || error?.message || "unreachable");

    return {
      ok: false,
      finding: `Registration link unreachable (${reason}): ${parsed.href}`
    };
  }
}

const LINK_CHECK_TIMEOUT_MS = 12000;
const LINK_CHECK_MAX_REDIRECTS = 10;
// Queue-it and similar "virtual waiting room" services.
const WAITING_ROOM_URL_PATTERN = /queue-it\.net|queueittoken=|[?&]queueit/i;

/**
 * Recognises bot-protection answers (e.g. Cloudflare's "Performing security
 * verification" page, HTTP 403). Returns a description, or null.
 * A real "not found" (404) or server error is never treated as protection.
 */
function detectBotProtection(status, headers) {
  if (![403, 429, 503].includes(status)) return null;
  const server = String(headers.get("server") || "").toLowerCase();
  if (headers.get("cf-mitigated") || server.includes("cloudflare") || headers.get("cf-ray")) {
    return "Cloudflare bot protection";
  }
  if (server.includes("akamaighost") || headers.get("akamai-grn")) return "Akamai bot protection";
  if (headers.get("x-datadome") || headers.get("x-dd-b")) return "DataDome bot protection";
  if (server.includes("sucuri") || headers.get("x-sucuri-id")) return "Sucuri bot protection";
  if (headers.get("x-iinfo") || String(headers.get("set-cookie") || "").includes("incap_ses")) {
    return "Imperva bot protection";
  }
  return null;
}
const LINK_CHECK_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9"
};

/**
 * Checks every DISTINCT registration URL once (the events page reuses the
 * same few links on hundreds of cards) and copies the result onto each card.
 * Links still unchecked when `deadline` (epoch ms) passes are marked as
 * "not checked" instead of making the whole scan time out.
 */
async function attachRegistrationLinkChecks(events, { concurrency = 8, deadline = Infinity } = {}) {
  const resultsByUrl = new Map();
  const queue = [...new Set(events.map(event => String(event.registrationUrl || "").trim()))];

  const workers = Array.from(
    { length: Math.min(concurrency, queue.length) },
    async () => {
      while (queue.length > 0) {
        const url = queue.shift();
        if (Date.now() > deadline) {
          resultsByUrl.set(url, {
            ok: null,
            finding: `Registration link not checked (scan time limit reached): ${url}`
          });
          continue;
        }
        resultsByUrl.set(url, await checkSingleRegistrationLink(url));
      }
    }
  );

  await Promise.all(workers);

  for (const event of events) {
    const check = resultsByUrl.get(String(event.registrationUrl || "").trim());
    if (!check) continue;

    event.registrationLinkValid = check.ok;
    event.registrationLinkNote = check.note || null;

    if (check.ok !== true && check.finding) {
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

  return { uniqueLinks: resultsByUrl.size };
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

      let pageLocation = locationSegments.join(" / ");

      // Cards outside any tab or accordion (the few at the top of the page,
      // under the "Upcoming Events" title) are named "Featured Events", so
      // their location is never blank and never clashes with the Upcoming status.
      if (!pageLocation) {
        pageLocation = "Featured Events";
      }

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
   SCREENSHOT CAPTURE (SQLITE LOCALLY, SUPABASE ON VERCEL)
========================================================= */

async function captureExpiredCardScreenshots(page, events, deadline = Infinity) {
  const totalCards = await page.locator(".event-card").count().catch(() => 0);

  for (const event of events) {
    if (event.status !== "expired") continue;

    event.eventId = createEventId(event);

    if (Date.now() > deadline) {
      event.screenshotError = "Screenshot skipped (scan time limit reached)";
      event.screenshotAvailable = false;
      event.screenshotUrl = null;
      continue;
    }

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

      await saveScreenshotToDatabase(event, screenshotBuffer);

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
   BROWSER LAUNCH (LOCAL PLAYWRIGHT OR VERCEL HEADLESS CHROMIUM)
========================================================= */

const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

async function launchBrowser() {
  if (IS_VERCEL) {
    // The events site sits behind a JavaScript bot challenge, so a plain
    // fetch() only ever receives the challenge page. A real (headless)
    // browser runs the challenge exactly like the local Playwright scan does.
    let playwrightCore;
    let sparticuz;

    try {
      playwrightCore = require("playwright-core");
      const chromiumModule = await import("@sparticuz/chromium");
      sparticuz = chromiumModule.default || chromiumModule;
    } catch (error) {
      throw new Error(
        `Headless Chromium could not be loaded on Vercel (${error.message}). Check that playwright-core and @sparticuz/chromium are installed.`
      );
    }

    // No WebGL needed for reading cards; saves memory and start-up time.
    sparticuz.setGraphicsMode = false;

    return playwrightCore.chromium.launch({
      executablePath: await sparticuz.executablePath(),
      args: [...sparticuz.args, "--disable-blink-features=AutomationControlled"],
      headless: true
    });
  }

  if (!localPlaywright?.chromium) {
    throw new Error("Local playwright package is not loaded.");
  }

  return localPlaywright.chromium.launch({
    headless: true,
    args: [
      "--disable-blink-features=AutomationControlled",
      "--no-sandbox"
    ]
  });
}

/* =========================================================
   MAIN PAGE SCAN (SAME CODE PATH LOCALLY AND ON VERCEL)
========================================================= */

// Vercel Hobby functions stop at 300s. Keep a safety margin for building
// the report and sending the email after a scheduled scan.
const SCAN_TIME_BUDGET_MS = Number(
  process.env.SCAN_TIME_BUDGET_MS || (IS_VERCEL ? 230000 : 600000)
);
const PAGE_LOAD_TIMEOUT_MS = IS_VERCEL ? 75000 : 60000;
const CARD_STABLE_MS = 4000;

/**
 * Waits until the event cards are present AND the page has settled.
 *
 * The events site runs a bot challenge and then reloads itself once more
 * (".../events?_rand=..."). During that reload the cards briefly disappear
 * (measured: present at ~14s, gone ~15–26s, back at ~27s). Counting at the
 * wrong moment returns 0 cards, so require the count to stay unchanged,
 * with no main-frame navigation, for CARD_STABLE_MS.
 */
async function waitForStableCards(page, timeoutMs, stats = {}) {
  const end = Date.now() + timeoutMs;
  let lastNavigationAt = Date.now();
  stats.navigations = stats.navigations || 0;
  stats.maxCards = stats.maxCards || 0;
  stats.countChanges = stats.countChanges || 0;
  const onNavigation = frame => {
    if (frame === page.mainFrame()) {
      lastNavigationAt = Date.now();
      stats.navigations += 1;
    }
  };

  page.on("framenavigated", onNavigation);

  try {
    let lastCount = -1;
    let countStableSince = Date.now();

    while (Date.now() < end) {
      const count = await page.locator(".event-card").count().catch(() => 0);

      if (count !== lastCount) {
        lastCount = count;
        countStableSince = Date.now();
        stats.countChanges += 1;
      }
      if (count > stats.maxCards) stats.maxCards = count;

      const settled =
        Date.now() - countStableSince >= CARD_STABLE_MS &&
        Date.now() - lastNavigationAt >= CARD_STABLE_MS;

      if (count > 0 && settled) {
        return count;
      }

      await new Promise(resolve => setTimeout(resolve, 500));
    }

    return Math.max(lastCount, 0);
  } finally {
    page.off("framenavigated", onNavigation);
  }
}

async function scanPage(pageUrl) {
  const scanStartedAt = Date.now();
  const deadline = scanStartedAt + SCAN_TIME_BUDGET_MS;
  const timings = {};
  let lap = Date.now();
  const markTiming = label => {
    timings[label] = Date.now() - lap;
    lap = Date.now();
  };

  let browser;
  let results;
  let interactionsUsed = false;
  let loadAttempts = 1;
  const loadStats = {};

  try {
    browser = await launchBrowser();
    markTiming("browserLaunchMs");

    const contextOptions = {
      viewport: {
        width: 1280,
        height: 800
      },
      userAgent: BROWSER_USER_AGENT,
      locale: "en-US"
    };

    const openPage = async (context, timeoutMs) => {
      const newPage = await context.newPage();
      newPage.setDefaultTimeout(15000);
      newPage.setDefaultNavigationTimeout(timeoutMs);
      await newPage.goto(pageUrl, {
        waitUntil: "domcontentloaded",
        timeout: timeoutMs
      });
      return newPage;
    };

    let context = await browser.newContext(contextOptions);
    let page = await openPage(context, PAGE_LOAD_TIMEOUT_MS);

    let cardCount = await waitForStableCards(page, PAGE_LOAD_TIMEOUT_MS, loadStats);
    markTiming("pageLoadMs");

    // All event cards are already in the DOM on the Standard Process page
    // (verified: clicking tabs/accordions changed none of the 518 cards and
    // cost ~17s). Only interact with the page if no cards were found.
    if (cardCount === 0) {
      interactionsUsed = true;
      await clickVisibleTabCandidates(page);
      await expandAccordions(page);
      await page.waitForTimeout(300);
      cardCount = await page.locator(".event-card").count().catch(() => 0);
      markTiming("interactionsMs");
    }

    // Still no cards: the page was slow or only partly loaded (seen once on
    // a scheduled run: 0 cards after 76s, while a run 7 minutes earlier found
    // 464). Load it once more in a fresh browser tab, if time allows.
    if (cardCount === 0) {
      const retryTimeoutMs = Math.min(PAGE_LOAD_TIMEOUT_MS, deadline - Date.now() - 60000);
      if (retryTimeoutMs >= 30000) {
        loadAttempts = 2;
        console.warn(
          `No event cards found on the first try; loading the page again (up to ${Math.round(retryTimeoutMs / 1000)}s).`
        );
        await context.close().catch(() => {});
        context = await browser.newContext(contextOptions);
        try {
          page = await openPage(context, retryTimeoutMs);
          cardCount = await waitForStableCards(page, retryTimeoutMs, loadStats);
        } catch (error) {
          console.warn("Second page load failed:", error.message);
          cardCount = 0;
        }
        markTiming("retryPageLoadMs");
      }
    }

    // Never report "0 events" as a real result: it would be saved, emailed
    // and make the next audit report every card as new.
    if (cardCount === 0) {
      const html = await page.content().catch(() => "");
      const pageTitle = await page.title().catch(() => "");
      const bodyText = await page.evaluate(() => (document.body?.innerText || "").replace(/\s+/g, " ").slice(0, 300)).catch(() => "");
      console.warn("No event cards found:", JSON.stringify({
        attempts: loadAttempts,
        url: page.url(),
        title: pageTitle,
        htmlLength: html.length,
        ...loadStats,
        bodyText
      }));
      if (/slowAES|aes\.min\.js/i.test(html) || html.length < 5000) {
        throw new Error(
          "The website's bot protection did not let the scanner through (only the challenge page was received). Try again, or ask the web team to allow this scanner."
        );
      }
      throw new Error(
        `The Events page did not show any event cards${loadAttempts > 1 ? " (tried twice)" : ""}. ` +
        "This is usually a temporary website issue (the page was slow or only partly loaded). " +
        "No report was saved. Please try again in a few minutes."
      );
    }

    const events = await extractCards(page, pageUrl);
    markTiming("extractMs");
    const now = new Date();

    results = events.map(event => {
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

      const result = {
        ...event,
        status,
        statusReason: reason,
        findings: reason ? [reason] : [],
        eventEndUtc: parsed.endIso,
        screenshotAvailable: false,
        screenshotUrl: null,
        screenshotError: null
      };
      result.eventId = createEventId(result);
      return result;
    });

    await cleanupOldScreenshots();
    // Screenshots need the open page, so take them before closing the browser.
    // Leave at least 60s of the budget for the registration link checks.
    await captureExpiredCardScreenshots(page, results, deadline - 60000);
    markTiming("screenshotsMs");
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
  }

  const linkStats = await attachRegistrationLinkChecks(results, { deadline });
  markTiming("linkChecksMs");

  const expiredWithoutScreenshot = results
    .filter(event => event.status === "expired" && !event.screenshotAvailable)
    .map(event => event.eventId);

  const existing = await findExistingScreenshots(expiredWithoutScreenshot).catch(error => {
    console.error("Could not look up earlier screenshots:", error.message);
    return new Map();
  });

  for (const event of results) {
    const capturedAt = existing.get(event.eventId);
    if (capturedAt) {
      event.screenshotUrl = `/api/screenshots/${encodeURIComponent(event.eventId)}`;
      event.screenshotAvailable = true;
      event.screenshotCapturedAt = capturedAt;
    }
  }

  timings.totalMs = Date.now() - scanStartedAt;

  const diagnostics = {
    environment: IS_VERCEL ? "vercel" : "local",
    cardsFound: results.length,
    uniqueRegistrationLinks: linkStats.uniqueLinks,
    tabAndAccordionClicks: interactionsUsed,
    pageLoadAttempts: loadAttempts,
    pageNavigations: loadStats.navigations,
    timings
  };

  console.log("Scan finished:", JSON.stringify(diagnostics));

  return withEndingSoon({
    pageUrl,
    scannedAt: new Date(scanStartedAt).toISOString(),
    total: results.length,
    expired: results.filter(x => x.status === "expired").length,
    upcoming: results.filter(x => x.status === "upcoming").length,
    diagnostics,
    events: results
  });
}

/* =========================================================
   MANUAL SCAN API (BLOCKED ONLY WHILE SCHEDULED SCAN IS RUNNING)
========================================================= */

/**
 * Guard: only one manual audit at a time.
 * - In this process a simple flag is used.
 * - With a database (Vercel) the claim is a row in monitor_state, taken
 *   atomically, so two requests on different servers cannot both start.
 * - The claim expires after a few minutes, so a crashed or timed-out audit
 *   can never block new audits for long.
 * - If the guard itself fails (for example a database hiccup) the audit still
 *   runs: the guard may never stop a legitimate audit because of its own error.
 */
const MANUAL_SCAN_CLAIM_KEY = "manual_scan_claim";
const MANUAL_SCAN_CLAIM_TTL_SECONDS = 360; // longer than the 300 s function limit
let manualScanClaim = null;

async function claimManualScan() {
  const now = Date.now();
  if (manualScanClaim && now - manualScanClaim.at < MANUAL_SCAN_CLAIM_TTL_SECONDS * 1000) {
    return null;
  }

  // Set before any await so two requests in the same moment cannot both pass.
  const claim = { token: crypto.randomUUID(), at: now };
  manualScanClaim = claim;

  if (pgPool) {
    try {
      await initSupabaseSchema();
      const result = await dbQuery(
        `
          INSERT INTO monitor_state (state_key, payload, updated_at)
          VALUES ($1, $2::jsonb, NOW())
          ON CONFLICT (state_key)
          DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()
          WHERE monitor_state.updated_at < NOW() - ($3::double precision * INTERVAL '1 second')
          RETURNING state_key
        `,
        [
          MANUAL_SCAN_CLAIM_KEY,
          JSON.stringify({ token: claim.token, claimedAt: new Date(now).toISOString() }),
          MANUAL_SCAN_CLAIM_TTL_SECONDS
        ]
      );
      if (result.rowCount === 0) {
        manualScanClaim = null;
        return null; // another server is running a manual audit right now
      }
    } catch (error) {
      console.warn("Manual audit guard unavailable, continuing without it:", error.message);
    }
  }

  return claim;
}

async function releaseManualScan(claim) {
  if (!claim) return;
  if (manualScanClaim && manualScanClaim.token === claim.token) manualScanClaim = null;
  if (!pgPool) return;
  try {
    await dbQuery(
      `DELETE FROM monitor_state WHERE state_key = $1 AND payload->>'token' = $2`,
      [MANUAL_SCAN_CLAIM_KEY, claim.token]
    );
  } catch (error) {
    console.warn("Could not release the manual audit guard (it expires by itself):", error.message);
  }
}

// True while a manual audit is running (this server, or on Postgres any server).
async function isManualScanRunning() {
  const now = Date.now();
  if (manualScanClaim && now - manualScanClaim.at < MANUAL_SCAN_CLAIM_TTL_SECONDS * 1000) return true;
  if (!pgPool) return false;
  try {
    await initSupabaseSchema();
    const r = await dbQuery(
      `SELECT 1 FROM monitor_state WHERE state_key = $1
         AND updated_at > NOW() - ($2::double precision * INTERVAL '1 second')`,
      [MANUAL_SCAN_CLAIM_KEY, MANUAL_SCAN_CLAIM_TTL_SECONDS]
    );
    return r.rowCount > 0;
  } catch {
    return false; // never block the schedule because of the guard itself
  }
}

// A due scheduled audit lets a manual audit that is already running finish
// first. Waits at most maxMs (kept well under the 300 s function limit), then
// runs anyway, so the schedule can never be held up for long.
async function waitForManualScan(maxMs = 75000) {
  const until = Date.now() + maxMs;
  while (Date.now() < until && await isManualScanRunning()) {
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
}

app.post("/api/scan", async (req, res) => {
  if (await isScheduledScanRunning()) {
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

  const manualClaim = await claimManualScan();
  if (!manualClaim) {
    res.set("Retry-After", "30");
    return res.status(429).json({
      error: "An audit is already running. Please wait for it to finish, then try again."
    });
  }

  // A scheduled audit may have started while this request was claiming.
  if (await isScheduledScanRunning()) {
    await releaseManualScan(manualClaim);
    return res.status(409).json({
      error: "A scheduled audit is currently running. Manual scanning will unlock as soon as the automated audit finishes."
    });
  }

  const scanStartedMs = Date.now();
  try {
    const results = await scanPage(pageUrl);
    await recordAuditRun("manual", results);
    await logActivity("audit", auditLogData("manual", "completed", results, scanStartedMs));

    return res.json(results);
  } catch (error) {
    console.error("Manual scan failed:", error);
    await logActivity("audit", {
      kind: "manual",
      status: "failed",
      durationMs: Date.now() - scanStartedMs,
      error: String(error.message || "").slice(0, 300)
    });

    return res.status(500).json({
      error: `The page could not be scanned: ${error.message}`,
      details: error.message
    });
  } finally {
    await releaseManualScan(manualClaim);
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
    },
    // A stuck mail server must not hold a scheduled run for minutes.
    connectionTimeout: 20000,
    greetingTimeout: 20000,
    socketTimeout: 60000
  });
}

/**
 * Sends one email, trying again if the mail server drops the connection or
 * answers with an error. Every attempt uses the SAME Message-ID, so if an
 * earlier attempt was in fact delivered (the connection can drop after the
 * server accepted the message but before the app saw the answer), mail
 * systems such as Gmail recognise it and do not show a second copy.
 * Returns { ok, attempts, error } and never throws.
 */
const MAIL_ATTEMPTS = 3;
const MAIL_RETRY_DELAYS_MS = [3000, 8000];

function describeMailError(err) {
  const parts = [];
  if (err && err.code) parts.push(err.code);
  if (err && err.command) parts.push(`during ${err.command}`);
  if (err && err.responseCode) parts.push(`reply ${err.responseCode}`);
  const text = String((err && err.message) || "unknown error").replace(/\s+/g, " ").slice(0, 200);
  return parts.length ? `${text} (${parts.join(", ")})` : text;
}

async function sendMailWithRetry(transporter, mail, label, deadlineMs) {
  const from = String(mail.from || process.env.SMTP_USER || "monitor@localhost");
  const domain = (from.match(/@([^>\s]+)/) || [])[1] || "localhost";
  const messageId = `<${crypto.randomUUID()}@${domain}>`;
  let lastError = null;

  for (let attempt = 1; attempt <= MAIL_ATTEMPTS; attempt += 1) {
    try {
      await transporter.sendMail({ ...mail, messageId });
      if (attempt > 1) console.log(`Email to ${label} went through on attempt ${attempt}.`);
      return { ok: true, attempts: attempt, error: null };
    } catch (err) {
      lastError = describeMailError(err);
      console.error(`Email to ${label} failed (attempt ${attempt} of ${MAIL_ATTEMPTS}): ${lastError}`);
      // A permanent "no" from the mail server (5xx) will not change on retry.
      if (err && err.responseCode >= 500 && err.responseCode < 600) break;
      const wait = MAIL_RETRY_DELAYS_MS[attempt - 1];
      if (attempt === MAIL_ATTEMPTS || wait == null) break;
      if (deadlineMs && Date.now() + wait > deadlineMs) break;
      await new Promise(resolve => setTimeout(resolve, wait));
    }
  }
  return { ok: false, attempts: MAIL_ATTEMPTS, error: lastError };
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

/* ---------- Report content (Excel / CSV / email) ---------- */


const HTTP_STATUS_TEXT = {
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

// Plain-language reason a registration link failed (same wording as the app).
function describeLinkProblem(event) {
  const findings = Array.isArray(event?.findings) ? event.findings : [];
  const finding = findings.find(item => typeof item === "string" && /registration link/i.test(item)) || "";

  if (/^Missing registration link/i.test(finding) || !String(event?.registrationUrl || "").trim()) {
    return "This event card has no registration link.";
  }
  if (/^Malformed registration link/i.test(finding)) return "The link is not a valid web address.";
  const protocol = finding.match(/Unsupported registration link protocol \(([^)]+)\)/i);
  if (protocol) return `The link is not a web page link (${protocol[1]} link).`;
  if (/redirects in a loop/i.test(finding)) return "The link keeps redirecting and never opens a page.";
  const http = finding.match(/returned HTTP (\d{3})/i);
  if (http) {
    const code = Number(http[1]);
    return HTTP_STATUS_TEXT[code] ||
      (code >= 500 ? `The website had a server error (${code}).` : `The website returned an error (${code}).`);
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



function isNewEvent(event) {
  return Array.isArray(event?.changeTags) && event.changeTags.includes("new");
}

function formatAuditTime(iso, timezone) {
  if (!iso) return "";
  let dt = DateTime.fromISO(String(iso));
  if (!dt.isValid) return String(iso);
  if (timezone) {
    const zoned = dt.setZone(timezone);
    if (zoned.isValid) dt = zoned;
  }
  return dt.toFormat("MMM d, yyyy 'at' h:mm a ZZZZ");
}

function describeAuditRun(results) {
  const kind = results.kind === "scheduled" ? "Scheduled audit" : results.kind === "manual" ? "Manual audit" : "Audit";
  return results.runId ? `${kind} #${results.runId}` : kind;
}

// Plain-language link check for the report ("Working", "Broken – …").
function describeLinkCheckShort(event) {
  if (event.registrationLinkValid === true) return "Working";
  if (event.registrationLinkValid === false) return `Broken – ${describeLinkProblem(event)}`;
  if (!String(event.registrationUrl || "").trim()) return "No link on the card";
  if (event.registrationLinkNote) return `Not checked – ${event.registrationLinkNote}`;
  return "Not checked";
}

function absoluteScreenshotUrl(event) {
  if (!event.screenshotAvailable || !event.screenshotUrl) return "";
  if (/^https?:\/\//i.test(event.screenshotUrl)) return event.screenshotUrl;
  const base = getAppBaseUrl();
  return base ? `${base}${event.screenshotUrl}` : event.screenshotUrl;
}

// Columns of every event list (Excel tabs and CSV), in reading order.
const REPORT_COLUMNS = [
  { header: "Status", width: 12, value: event => event.status === "expired" ? "Expired" : "Upcoming" },
  { header: "New Card", width: 11, value: event => isNewEvent(event) ? "New" : "" },
  { header: "Event Title", width: 44, value: event => event.title },
  { header: "Date & Time", width: 34, value: event => event.date },
  { header: "Page Location", width: 30, value: event => event.pageLocation || event.location || "" },
  { header: "Venue", width: 24, value: event => event.venue },
  { header: "CE Credits", width: 14, value: event => event.credit },
  { header: "Registration Link", width: 34, value: event => describeLinkCheckShort(event) },
  { header: "Registration URL", width: 44, value: event => event.registrationUrl },
  { header: "Description", width: 56, value: event => event.description },
  { header: "Audit Note", width: 30, value: event => event.endingSoon ? `Ending soon: ${describeEndsIn(event.endsInDays).toLowerCase()}` : event.statusReason },
  { header: "Expired Card Screenshot", width: 30, value: event => absoluteScreenshotUrl(event) }
];

function createReportRows(results) {
  const headers = REPORT_COLUMNS.map(column => column.header);
  const rows = (results.events || []).map(event =>
    REPORT_COLUMNS.map(column => column.value(event) ?? "")
  );
  return { headers, rows };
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

function toTitleCaseLabel(text) {
  const value = String(text || "").trim();
  if (!value || value !== value.toUpperCase()) return value;
  return value.toLowerCase().replace(/\b([a-z])/g, letter => letter.toUpperCase());
}

function excelColumnLetter(index) {
  let n = index;
  let letters = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
}

const REPORT_EXTRA_COLORS = {
  newBg: "FFFBF5E9",
  newText: "FF8A5A12",
  newBorder: "FFC2872B",
  noteText: "FF5F6B64",
  noteBg: "FFF1F3F1",
  gold: "FFC2872B",
  goldSoft: "FFFBF5E9",
  link: "FF00573D",
  soonBg: "FFF4EEF8",
  soonText: "FF5B3480",
  soonBorder: "FFD9C8E6"
};

const XL_FONT = "Calibri";

function fillOf(argb) {
  return { type: "pattern", pattern: "solid", fgColor: { argb } };
}

function styleBannerCell(cell, { value, size = 10, bold = false, italic = false, color, fill }) {
  cell.value = value;
  cell.font = { name: XL_FONT, size, bold, italic, color: { argb: color } };
  cell.fill = fillOf(fill);
  cell.alignment = { vertical: "middle", horizontal: "left", indent: 1, wrapText: true };
}

function setHyperlink(cell, url, label) {
  const text = String(url || "").trim();
  if (!/^https?:\/\//i.test(text)) {
    cell.value = text;
    return false;
  }
  cell.value = { text: label || text, hyperlink: text };
  return true;
}

/* One event list: the "All Events" tab or one page-section tab */
function populateStyledAuditSheet(worksheet, headers, eventRows, metaInfo = {}) {
  const HEADER_ROW = 6;
  const lastCol = excelColumnLetter(headers.length);
  const col = name => headers.indexOf(name);
  const idx = {
    status: col("Status"),
    isNew: col("New Card"),
    title: col("Event Title"),
    date: col("Date & Time"),
    location: col("Page Location"),
    description: col("Description"),
    note: col("Audit Note"),
    link: col("Registration Link"),
    url: col("Registration URL"),
    shot: col("Expired Card Screenshot")
  };

  worksheet.views = [{ state: "frozen", ySplit: HEADER_ROW, xSplit: idx.title >= 0 ? idx.title + 1 : 0, showGridLines: false }];
  worksheet.properties.tabColor = { argb: BRAND_COLORS.greenPrimary };

  // Row 1: title
  worksheet.mergeCells(`A1:${lastCol}1`);
  styleBannerCell(worksheet.getCell("A1"), {
    value: `Events Content Monitor  ·  ${metaInfo.sheetLabel || "Event Audit"}`,
    size: 15,
    bold: true,
    color: BRAND_COLORS.white,
    fill: BRAND_COLORS.greenDark
  });
  worksheet.getRow(1).height = 32;

  // Row 2: what was audited and when
  worksheet.mergeCells(`A2:${lastCol}2`);
  styleBannerCell(worksheet.getCell("A2"), {
    value: [
      metaInfo.pageUrl ? `Page: ${metaInfo.pageUrl}` : "",
      metaInfo.scannedAt ? `Audited: ${formatAuditTime(metaInfo.scannedAt, metaInfo.timezone)}` : "",
      metaInfo.runLabel || ""
    ].filter(Boolean).join("     ·     "),
    color: BRAND_COLORS.greenDark,
    fill: BRAND_COLORS.greenSoft
  });
  worksheet.getRow(2).height = 20;

  // Row 3: the numbers for this tab
  const valueAt = (row, i) => (i >= 0 ? String(row[i] ?? "") : "");
  const expiredCount = eventRows.filter(r => valueAt(r, idx.status) === "Expired").length;
  const newCount = eventRows.filter(r => valueAt(r, idx.isNew) === "New").length;
  const isSoonRow = row => /^Ending soon/.test(valueAt(row, idx.note));
  const soonCount = eventRows.filter(isSoonRow).length;
  const brokenCount = eventRows.filter(r => /^Broken/.test(valueAt(r, idx.link))).length;
  worksheet.mergeCells(`A3:${lastCol}3`);
  const totals = worksheet.getCell("A3");
  totals.value = {
    richText: [
      { text: `${eventRows.length} events`, font: { name: XL_FONT, size: 11, bold: true, color: { argb: BRAND_COLORS.greenDark } } },
      { text: "     ·     ", font: { name: XL_FONT, size: 11, color: { argb: BRAND_COLORS.textMuted } } },
      { text: `${expiredCount} expired`, font: { name: XL_FONT, size: 11, bold: true, color: { argb: expiredCount ? BRAND_COLORS.expiredText : BRAND_COLORS.textMuted } } },
      { text: "     ·     ", font: { name: XL_FONT, size: 11, color: { argb: BRAND_COLORS.textMuted } } },
      { text: `${eventRows.length - expiredCount} upcoming`, font: { name: XL_FONT, size: 11, bold: true, color: { argb: BRAND_COLORS.upcomingText } } },
      { text: ` (${soonCount} ending soon)`, font: { name: XL_FONT, size: 11, bold: Boolean(soonCount), color: { argb: soonCount ? REPORT_EXTRA_COLORS.soonText : BRAND_COLORS.textMuted } } },
      { text: "     ·     ", font: { name: XL_FONT, size: 11, color: { argb: BRAND_COLORS.textMuted } } },
      { text: `${newCount} new card${newCount === 1 ? "" : "s"}`, font: { name: XL_FONT, size: 11, bold: true, color: { argb: newCount ? REPORT_EXTRA_COLORS.newText : BRAND_COLORS.textMuted } } },
      { text: "     ·     ", font: { name: XL_FONT, size: 11, color: { argb: BRAND_COLORS.textMuted } } },
      { text: `${brokenCount} broken link${brokenCount === 1 ? "" : "s"}`, font: { name: XL_FONT, size: 11, bold: true, color: { argb: brokenCount ? BRAND_COLORS.expiredText : BRAND_COLORS.textMuted } } }
    ]
  };
  totals.fill = fillOf(BRAND_COLORS.white);
  totals.alignment = { vertical: "middle", horizontal: "left", indent: 1 };
  worksheet.getRow(3).height = 24;

  // Row 4: colour key
  worksheet.mergeCells(`A4:${lastCol}4`);
  const key = worksheet.getCell("A4");
  key.value = {
    richText: [
      { text: "Colour key:   ", font: { name: XL_FONT, size: 9.5, bold: true, color: { argb: BRAND_COLORS.textMuted } } },
      { text: " Expired ", font: { name: XL_FONT, size: 9.5, bold: true, color: { argb: BRAND_COLORS.expiredText } } },
      { text: "= red row     ", font: { name: XL_FONT, size: 9.5, color: { argb: BRAND_COLORS.textMuted } } },
      { text: " New ", font: { name: XL_FONT, size: 9.5, bold: true, color: { argb: REPORT_EXTRA_COLORS.newText } } },
      { text: "= new card (amber)     ", font: { name: XL_FONT, size: 9.5, color: { argb: BRAND_COLORS.textMuted } } },
      { text: " Ending soon ", font: { name: XL_FONT, size: 9.5, bold: true, color: { argb: REPORT_EXTRA_COLORS.soonText } } },
      { text: `= ends within ${ENDING_SOON_DAYS} days (plum)     `, font: { name: XL_FONT, size: 9.5, color: { argb: BRAND_COLORS.textMuted } } },
      { text: " Not checked ", font: { name: XL_FONT, size: 9.5, bold: true, color: { argb: REPORT_EXTRA_COLORS.noteText } } },
      { text: "= link the website did not let us check (grey)     ", font: { name: XL_FONT, size: 9.5, color: { argb: BRAND_COLORS.textMuted } } },
      { text: "Use the filter arrows in the header row to show only what you need.", font: { name: XL_FONT, size: 9.5, italic: true, color: { argb: BRAND_COLORS.textMuted } } }
    ]
  };
  key.fill = fillOf(BRAND_COLORS.zebraRow);
  key.alignment = { vertical: "middle", horizontal: "left", indent: 1 };
  worksheet.getRow(4).height = 19;
  worksheet.getRow(5).height = 6;

  // Header row
  const headerRow = worksheet.getRow(HEADER_ROW);
  headerRow.height = 30;
  headers.forEach((header, colIdx) => {
    const cell = headerRow.getCell(colIdx + 1);
    cell.value = header;
    cell.font = { name: XL_FONT, size: 11, bold: true, color: { argb: BRAND_COLORS.white } };
    cell.fill = fillOf(BRAND_COLORS.greenPrimary);
    const centered = colIdx === idx.status || colIdx === idx.isNew;
    cell.alignment = { vertical: "middle", horizontal: centered ? "center" : "left", wrapText: true, indent: centered ? 0 : 1 };
    cell.border = {
      bottom: { style: "medium", color: { argb: REPORT_EXTRA_COLORS.gold } },
      right: { style: "thin", color: { argb: BRAND_COLORS.greenDark } }
    };
  });

  // Event rows
  eventRows.forEach((rowValues, rowIdx) => {
    const excelRow = worksheet.getRow(HEADER_ROW + 1 + rowIdx);
    const isExpired = valueAt(rowValues, idx.status) === "Expired";
    const isNew = valueAt(rowValues, idx.isNew) === "New";
    const isSoon = !isExpired && isSoonRow(rowValues);
    const linkText = valueAt(rowValues, idx.link);

    const rowFill = isExpired
      ? BRAND_COLORS.expiredBg
      : rowIdx % 2 === 1 ? BRAND_COLORS.zebraRow : BRAND_COLORS.white;
    const rowBorder = isExpired ? BRAND_COLORS.expiredBorder : BRAND_COLORS.greenBorder;

    rowValues.forEach((val, colIdx) => {
      const cell = excelRow.getCell(colIdx + 1);
      cell.value = val ?? "";

      let fontColor = BRAND_COLORS.textDark;
      let bold = false;
      let underline = false;
      let fill = rowFill;
      let horizontal = "left";

      if (colIdx === idx.status) {
        bold = true;
        horizontal = "center";
        fontColor = isExpired ? BRAND_COLORS.expiredText : isSoon ? REPORT_EXTRA_COLORS.soonText : BRAND_COLORS.upcomingText;
        fill = isExpired ? BRAND_COLORS.expiredBg : isSoon ? REPORT_EXTRA_COLORS.soonBg : BRAND_COLORS.upcomingBg;
      } else if (colIdx === idx.isNew) {
        horizontal = "center";
        if (isNew) {
          bold = true;
          fontColor = REPORT_EXTRA_COLORS.newText;
          fill = REPORT_EXTRA_COLORS.newBg;
        }
      } else if (colIdx === idx.title) {
        bold = true;
        fontColor = isExpired ? BRAND_COLORS.expiredText : isNew ? REPORT_EXTRA_COLORS.newText : BRAND_COLORS.greenDark;
      } else if (colIdx === idx.location) {
        fontColor = BRAND_COLORS.greenDark;
        bold = isNew;
      } else if (colIdx === idx.link) {
        if (/^Broken/.test(linkText)) {
          bold = true;
          fontColor = BRAND_COLORS.expiredText;
          fill = BRAND_COLORS.expiredBg;
        } else if (/^Not checked|^No link/.test(linkText)) {
          fontColor = REPORT_EXTRA_COLORS.noteText;
          fill = REPORT_EXTRA_COLORS.noteBg;
        } else if (linkText === "Working") {
          fontColor = BRAND_COLORS.upcomingText;
          bold = true;
        }
      } else if (colIdx === idx.url || colIdx === idx.shot) {
        if (setHyperlink(cell, val, colIdx === idx.shot && val ? "View screenshot" : undefined)) {
          fontColor = REPORT_EXTRA_COLORS.link;
          underline = true;
        }
      } else if (colIdx === idx.note && isSoon) {
        bold = true;
        fontColor = REPORT_EXTRA_COLORS.soonText;
        fill = REPORT_EXTRA_COLORS.soonBg;
      } else if (colIdx === idx.description || colIdx === idx.note) {
        fontColor = isExpired && colIdx === idx.note ? BRAND_COLORS.expiredText : BRAND_COLORS.textMuted;
      } else if (isExpired && colIdx === idx.date) {
        fontColor = BRAND_COLORS.expiredText;
      }

      cell.font = { name: XL_FONT, size: 10.5, bold, underline, color: { argb: fontColor } };
      cell.fill = fillOf(fill);
      cell.alignment = { vertical: "top", horizontal, wrapText: true, indent: horizontal === "left" ? 1 : 0 };
      cell.border = {
        bottom: { style: "thin", color: { argb: rowBorder } },
        right: { style: "hair", color: { argb: rowBorder } }
      };
    });

    const maxLen = Math.max(valueAt(rowValues, idx.description).length * 0.7, valueAt(rowValues, idx.title).length * 1.6);
    excelRow.height = maxLen > 180 ? 60 : maxLen > 110 ? 46 : maxLen > 60 ? 32 : 22;
  });

  if (!eventRows.length) {
    worksheet.mergeCells(`A${HEADER_ROW + 1}:${lastCol}${HEADER_ROW + 1}`);
    const empty = worksheet.getCell(`A${HEADER_ROW + 1}`);
    empty.value = "No event cards in this section.";
    empty.font = { name: XL_FONT, size: 10.5, italic: true, color: { argb: BRAND_COLORS.textMuted } };
    empty.alignment = { indent: 1 };
  }

  worksheet.autoFilter = `A${HEADER_ROW}:${lastCol}${Math.max(HEADER_ROW, HEADER_ROW + eventRows.length)}`;

  headers.forEach((header, colIdx) => {
    worksheet.getColumn(colIdx + 1).width = REPORT_COLUMNS.find(column => column.header === header)?.width || 18;
  });

  worksheet.pageSetup = {
    orientation: "landscape",
    fitToPage: true,
    fitToWidth: 1,
    fitToHeight: 0,
    printTitlesRow: `${HEADER_ROW}:${HEADER_ROW}`
  };
}

/* First tab of the split-tab report: the key facts and short lists */
function populateSummarySheet(worksheet, results, metaInfo = {}) {
  const events = Array.isArray(results.events) ? results.events : [];
  const expired = events.filter(event => event.status === "expired");
  const newEvents = events.filter(isNewEvent);
  const broken = events.filter(event => event.registrationLinkValid === false);
  const endingSoon = events.filter(event => event.endingSoon);
  const notChecked = events.filter(event => event.registrationLinkNote).length;
  const WIDTHS = [44, 34, 32, 26, 44, 20];
  const LAST = excelColumnLetter(WIDTHS.length);

  worksheet.columns = WIDTHS.map(width => ({ width }));
  worksheet.views = [{ showGridLines: false }];
  worksheet.pageSetup = { orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 0 };

  let r = 1;
  const merged = (text, opts, height) => {
    worksheet.mergeCells(`A${r}:${LAST}${r}`);
    styleBannerCell(worksheet.getCell(`A${r}`), { value: text, ...opts });
    if (height) worksheet.getRow(r).height = height;
    r += 1;
  };
  const gap = (h = 12) => { worksheet.getRow(r).height = h; r += 1; };
  const section = (text, accent = BRAND_COLORS.greenPrimary) => {
    gap(14);
    merged(text, { size: 12, bold: true, color: BRAND_COLORS.white, fill: accent }, 24);
  };
  const keyValue = (label, value, link) => {
    const a = worksheet.getCell(`A${r}`);
    a.value = label;
    a.font = { name: XL_FONT, size: 10.5, bold: true, color: { argb: BRAND_COLORS.greenDark } };
    a.alignment = { vertical: "top", indent: 1 };
    worksheet.mergeCells(`B${r}:${LAST}${r}`);
    const b = worksheet.getCell(`B${r}`);
    const linked = link && setHyperlink(b, value);
    if (!linked) b.value = value;
    b.font = { name: XL_FONT, size: 10.5, underline: Boolean(linked), color: { argb: linked ? REPORT_EXTRA_COLORS.link : BRAND_COLORS.textDark } };
    b.alignment = { vertical: "top", horizontal: "left", wrapText: true };
    [a, b].forEach(cell => {
      cell.border = { bottom: { style: "hair", color: { argb: BRAND_COLORS.greenBorder } } };
    });
    worksheet.getRow(r).height = 19;
    r += 1;
  };

  // Five coloured tiles: label row + big number row
  const tiles = (items) => {
    const labelRow = worksheet.getRow(r);
    const numberRow = worksheet.getRow(r + 1);
    labelRow.height = 22;
    numberRow.height = 38;
    items.forEach((tile, i) => {
      const label = labelRow.getCell(i + 1);
      const number = numberRow.getCell(i + 1);
      label.value = tile.label.toUpperCase();
      label.font = { name: XL_FONT, size: 9.5, bold: true, color: { argb: tile.text } };
      number.value = tile.value;
      number.font = { name: XL_FONT, size: 22, bold: true, color: { argb: tile.text } };
      [label, number].forEach(cell => {
        cell.fill = fillOf(tile.bg);
        cell.alignment = { vertical: "middle", horizontal: "center" };
        cell.border = {
          left: { style: "thick", color: { argb: BRAND_COLORS.white } },
          right: { style: "thick", color: { argb: BRAND_COLORS.white } }
        };
      });
      label.border.top = { style: "medium", color: { argb: tile.accent } };
    });
    r += 2;
  };

  const table = (headers, rows, emptyText, tone, linkCols = []) => {
    const headRow = worksheet.getRow(r);
    headRow.height = 20;
    headers.forEach((header, i) => {
      const cell = headRow.getCell(i + 1);
      cell.value = header;
      cell.font = { name: XL_FONT, size: 10.5, bold: true, color: { argb: BRAND_COLORS.greenDark } };
      cell.fill = fillOf(BRAND_COLORS.greenSoft);
      cell.alignment = { vertical: "middle", indent: 1 };
      cell.border = { bottom: { style: "thin", color: { argb: BRAND_COLORS.greenBorder } } };
    });
    r += 1;
    if (!rows.length) {
      worksheet.mergeCells(`A${r}:${LAST}${r}`);
      const cell = worksheet.getCell(`A${r}`);
      cell.value = emptyText;
      cell.font = { name: XL_FONT, size: 10.5, italic: true, color: { argb: BRAND_COLORS.textMuted } };
      cell.alignment = { indent: 1, vertical: "middle" };
      worksheet.getRow(r).height = 20;
      r += 1;
      return;
    }
    rows.forEach((values, rowIdx) => {
      const row = worksheet.getRow(r);
      values.forEach((value, i) => {
        const cell = row.getCell(i + 1);
        const linked = linkCols.includes(i) && setHyperlink(cell, value, value && i === linkCols[linkCols.length - 1] && /screenshot/i.test(headers[i]) ? "View screenshot" : undefined);
        if (!linked) cell.value = value ?? "";
        const color = linked ? REPORT_EXTRA_COLORS.link
          : i === 0 && tone === "bad" ? BRAND_COLORS.expiredText
          : i === 0 && tone === "new" ? REPORT_EXTRA_COLORS.newText
          : i === 0 && tone === "soon" ? REPORT_EXTRA_COLORS.soonText
          : i === 0 ? BRAND_COLORS.greenDark
          : BRAND_COLORS.textDark;
        cell.font = { name: XL_FONT, size: 10.5, bold: i === 0, underline: Boolean(linked), color: { argb: color } };
        cell.alignment = { vertical: "top", wrapText: true, indent: 1 };
        cell.fill = fillOf(rowIdx % 2 ? BRAND_COLORS.zebraRow : BRAND_COLORS.white);
        cell.border = { bottom: { style: "hair", color: { argb: BRAND_COLORS.greenBorder } } };
      });
      r += 1;
    });
  };

  merged("Events Content Monitor  ·  Audit Summary", { size: 17, bold: true, color: BRAND_COLORS.white, fill: BRAND_COLORS.greenDark }, 38);
  merged(
    "What this audit found, at a glance. Every event card is listed in the \"All Events\" tab, and again in one tab per section of the page.",
    { color: BRAND_COLORS.greenDark, fill: BRAND_COLORS.greenSoft },
    24
  );

  section("AUDIT DETAILS");
  keyValue("Audited page", results.pageUrl || "", true);
  keyValue("Audited on", formatAuditTime(results.scannedAt, metaInfo.timezone));
  keyValue("Audit", describeAuditRun(results));

  section("RESULTS AT A GLANCE");
  gap(6);
  tiles([
    { label: "Events", value: events.length, bg: BRAND_COLORS.greenSoft, text: BRAND_COLORS.greenDark, accent: BRAND_COLORS.greenPrimary },
    { label: "Expired", value: expired.length, bg: expired.length ? BRAND_COLORS.expiredBg : BRAND_COLORS.zebraRow, text: expired.length ? BRAND_COLORS.expiredText : BRAND_COLORS.textMuted, accent: BRAND_COLORS.expiredText },
    { label: "Upcoming", value: events.length - expired.length, bg: BRAND_COLORS.upcomingBg, text: BRAND_COLORS.upcomingText, accent: BRAND_COLORS.upcomingText },
    { label: `Ending soon (${ENDING_SOON_DAYS} days)`, value: endingSoon.length, bg: endingSoon.length ? REPORT_EXTRA_COLORS.soonBg : BRAND_COLORS.zebraRow, text: endingSoon.length ? REPORT_EXTRA_COLORS.soonText : BRAND_COLORS.textMuted, accent: REPORT_EXTRA_COLORS.soonText },
    { label: "New cards", value: newEvents.length, bg: newEvents.length ? REPORT_EXTRA_COLORS.newBg : BRAND_COLORS.zebraRow, text: newEvents.length ? REPORT_EXTRA_COLORS.newText : BRAND_COLORS.textMuted, accent: REPORT_EXTRA_COLORS.newText },
    { label: "Broken links", value: broken.length, bg: broken.length ? BRAND_COLORS.expiredBg : BRAND_COLORS.zebraRow, text: broken.length ? BRAND_COLORS.expiredText : BRAND_COLORS.textMuted, accent: BRAND_COLORS.expiredText }
  ]);
  if (notChecked) {
    merged(
      `${notChecked} registration link${notChecked === 1 ? " was" : "s were"} not checked because the website blocks automated checks. They are marked "Not checked" (grey) in the event tabs.`,
      { italic: true, size: 9.5, color: REPORT_EXTRA_COLORS.noteText, fill: REPORT_EXTRA_COLORS.noteBg },
      20
    );
  }
  if (results.changes?.warning) {
    gap(6);
    merged(`Check the page: ${results.changes.warning}`, { bold: true, color: BRAND_COLORS.expiredText, fill: BRAND_COLORS.expiredBg }, 34);
  }

  section(`NEW CARDS FOUND (${newEvents.length})`, REPORT_EXTRA_COLORS.newText);
  table(
    ["Event title", "Date & time", "Page location", "Venue", "Registration URL"],
    newEvents.map(event => [event.title, event.date, event.pageLocation || "", event.venue || "", event.registrationUrl || ""]),
    "No new cards were found in this audit.",
    "new",
    [4]
  );

  section(`EVENTS ENDING SOON: WITHIN ${ENDING_SOON_DAYS} DAYS (${endingSoon.length})`, endingSoon.length ? REPORT_EXTRA_COLORS.soonText : BRAND_COLORS.greenPrimary);
  table(
    ["Event title", "Date & time", "Ends", "Page location", "Registration URL"],
    endingSoon.map(event => [event.title, event.date, describeEndsIn(event.endsInDays), event.pageLocation || "", event.registrationUrl || ""]),
    `No events end in the next ${ENDING_SOON_DAYS} days.`,
    "soon",
    [4]
  );

  section(`EXPIRED EVENTS (${expired.length})`, expired.length ? BRAND_COLORS.expiredText : BRAND_COLORS.greenPrimary);
  table(
    ["Event title", "Date & time", "Page location", "Audit note", "Screenshot"],
    expired.map(event => [event.title, event.date, event.pageLocation || "", event.statusReason || "", absoluteScreenshotUrl(event)]),
    "No expired events. Every listing is upcoming.",
    "bad",
    [4]
  );

  section(`BROKEN REGISTRATION LINKS (${broken.length})`, broken.length ? BRAND_COLORS.expiredText : BRAND_COLORS.greenPrimary);
  table(
    ["Event title", "Problem", "Page location", "Date & time", "Registration URL"],
    broken.map(event => [event.title, describeLinkProblem(event), event.pageLocation || "", event.date || "", event.registrationUrl || ""]),
    "No broken registration links. Every checked link works.",
    "bad",
    [4]
  );

  // Where the cards are on the page
  const groups = new Map();
  for (const event of events) {
    const key = getSplitGroupKey(event);
    const entry = groups.get(key) || { total: 0, expired: 0, isNew: 0, broken: 0, soon: 0 };
    entry.total += 1;
    if (event.endingSoon) entry.soon += 1;
    if (event.status === "expired") entry.expired += 1;
    if (isNewEvent(event)) entry.isNew += 1;
    if (event.registrationLinkValid === false) entry.broken += 1;
    groups.set(key, entry);
  }
  section(`EVENTS BY PAGE SECTION (${groups.size} sections)`);
  table(
    ["Page section (Excel tab)", "Events", "Expired", "New cards", "Broken links", "Ending soon"],
    [...groups.entries()].map(([name, g]) => [toTitleCaseLabel(name), g.total, g.expired, g.isNew, g.broken, g.soon]),
    "No event cards were found."
  );
}

async function createStyledExcelBuffer(results, requestedFormat, options = {}) {
  const formatMode = normalizeReportFormat(requestedFormat);
  const splitTabs = formatMode !== "xlsx-single";
  const { headers, rows } = createReportRows(results);

  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Standard Process Events Content Monitor";
  workbook.created = new Date(results.scannedAt || Date.now());

  const metaInfo = {
    pageUrl: results.pageUrl,
    scannedAt: results.scannedAt,
    timezone: options.timezone,
    runLabel: describeAuditRun(results)
  };

  if (!splitTabs) {
    const sheet = workbook.addWorksheet("All Events");
    populateStyledAuditSheet(sheet, headers, rows, { ...metaInfo, sheetLabel: "All Events" });
  } else {
    const usedSheetNames = new Set();
    const summarySheet = workbook.addWorksheet(sanitizeSheetName("Summary", usedSheetNames), {
      properties: { tabColor: { argb: BRAND_COLORS.greenDark } }
    });
    populateSummarySheet(summarySheet, results, metaInfo);

    const overviewSheet = workbook.addWorksheet(sanitizeSheetName("All Events", usedSheetNames));
    populateStyledAuditSheet(overviewSheet, headers, rows, { ...metaInfo, sheetLabel: "All Events" });

    const groupedMap = new Map();
    (results.events || []).forEach((event, i) => {
      const key = getSplitGroupKey(event);
      if (!groupedMap.has(key)) groupedMap.set(key, []);
      groupedMap.get(key).push(rows[i]);
    });

    for (const [groupName, groupRows] of groupedMap.entries()) {
      const groupSheet = workbook.addWorksheet(sanitizeSheetName(toTitleCaseLabel(groupName), usedSheetNames));
      populateStyledAuditSheet(groupSheet, headers, groupRows, { ...metaInfo, sheetLabel: toTitleCaseLabel(groupName) });
    }
  }

  const arrayBuffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(arrayBuffer);
}

/* Builds the report file (Excel or CSV) for a set of audit results */
async function buildReportFile(results, requestedFormat, options = {}) {
  results = prepareResults(results);
  const format = normalizeReportFormat(requestedFormat);
  const isCsv = format === "csv";
  let stamp = DateTime.fromISO(String(results.scannedAt || ""));
  if (!stamp.isValid) stamp = DateTime.now();
  if (options.timezone && stamp.setZone(options.timezone).isValid) stamp = stamp.setZone(options.timezone);
  const fileName = `event-audit-${stamp.toFormat("yyyy-MM-dd_HH-mm")}.${isCsv ? "csv" : "xlsx"}`;

  if (isCsv) {
    const { headers, rows } = createReportRows(results);
    return {
      fileName,
      format,
      contentType: "text/csv; charset=utf-8",
      buffer: Buffer.from("\uFEFF" + createCsv(headers, rows), "utf8")
    };
  }

  return {
    fileName,
    format,
    contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    buffer: await createStyledExcelBuffer(results, format, options)
  };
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

/* Approved recipient domains (ALLOWED_EMAIL_DOMAINS, comma separated).
   Empty = any domain is allowed. */
const ALLOWED_EMAIL_DOMAINS = String(process.env.ALLOWED_EMAIL_DOMAINS || "")
  .split(/[\s,;]+/)
  .map(domain => domain.trim().toLowerCase().replace(/^@/, ""))
  .filter(Boolean);

function isAllowedEmailDomain(email) {
  if (!ALLOWED_EMAIL_DOMAINS.length) return true;
  const domain = String(email || "").toLowerCase().split("@").pop();
  return ALLOWED_EMAIL_DOMAINS.some(allowed => domain === allowed || domain.endsWith(`.${allowed}`));
}

function splitByAllowedDomain(emails) {
  const allowed = [];
  const blocked = [];
  for (const email of emails || []) {
    (isAllowedEmailDomain(email) ? allowed : blocked).push(email);
  }
  return { allowed, blocked };
}

function describeAllowedDomains() {
  return ALLOWED_EMAIL_DOMAINS.map(domain => `@${domain}`).join(", ");
}

// Public address of the app, used for "Open report" links in emails.
function getAppBaseUrl() {
  const configured = String(process.env.APP_URL || "").trim();
  if (configured) return configured.replace(/\/+$/, "");
  const vercelHost = String(process.env.VERCEL_PROJECT_PRODUCTION_URL || "").trim();
  return vercelHost ? `https://${vercelHost.replace(/\/+$/, "")}` : "";
}

// Only shown when far fewer cards than usual were found (page may not
// have loaded fully). No other comparison details go in the email.
function buildPageWarningEmailParts(changes) {
  if (!changes?.warning) return { html: "", text: [] };
  return {
    html: `
      <div style="margin-top: 20px; padding: 12px 14px; border-radius: 8px; border-left: 4px solid #A9362F; background: #FFF8F7; font-size: 13px; color: #9D3029; font-weight: 600;">
        Check the page: ${escapeHtmlEmail(changes.warning)}
      </div>`,
    text: ["", `CHECK THE PAGE: ${changes.warning}`]
  };
}

// Recipients the last scheduled report could not reach even after retries,
// for the activity log (read afterwards; it never changes what is sent).
let lastReportEmailNotDelivered = [];

async function emailScheduledReport(settings, results) {
  const transporter = getEmailTransporter();
  lastReportEmailNotDelivered = [];

  const savedRecipients = Array.isArray(settings.emails) && settings.emails.length
    ? settings.emails
    : parseEmailList(settings.email).valid;
  const { allowed: recipients, blocked: blockedRecipients } = splitByAllowedDomain(savedRecipients);

  if (blockedRecipients.length) {
    console.warn(
      `Skipping recipient(s) outside the approved domains (${describeAllowedDomains()}): ${blockedRecipients.join(", ")}`
    );
  }

  if (!recipients.length) {
    throw new Error(
      `None of the saved recipients is on an approved email domain (${describeAllowedDomains()}). Update the schedule's recipients.`
    );
  }

  const changesEmail = buildPageWarningEmailParts(results.changes);
  const linkIssues = Number(results.linkIssues ?? countLinkIssues(results.events)) || 0;
  const appBaseUrl = getAppBaseUrl();
  const reportLink = appBaseUrl
    ? (results.runId ? `${appBaseUrl}/?run=${results.runId}` : appBaseUrl)
    : "";

  const runDt = DateTime.fromISO(results.scannedAt).setZone(settings.timezone);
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
  const reportFile = await buildReportFile(results, normalizedFormat, { timezone: settings.timezone });
  const fileName = reportFile.fileName;
  const attachment = reportFile.buffer;
  const fileContents = isCsv
    ? "every event card with its status, whether it is a new card, its page location and registration link check"
    : normalizedFormat === "xlsx-single"
      ? "every event card in one tab, with its status, whether it is a new card, its page location and registration link check"
      : "a Summary tab (results, new cards with their location, events ending soon, expired events, broken links), plus every event card in one tab and one tab per page section";

  const newEventsList = (results.events || []).filter(isNewEvent);
  const newCount = newEventsList.length;
  const brokenEvents = (results.events || []).filter(event => event.registrationLinkValid === false);
  const notCheckedCount = (results.events || []).filter(event => event.registrationLinkNote).length;

  const topNew = newEventsList.slice(0, 8);
  const newPreviewText = topNew.length
    ? [
        "",
        `NEW CARDS FOUND (${newEventsList.length})`,
        ...topNew.map((ev, i) => `${i + 1}. ${ev.title || "Untitled event"} — ${ev.date || "Date not listed"}${ev.pageLocation ? ` (${ev.pageLocation})` : ""}`),
        newEventsList.length > topNew.length ? `...and ${newEventsList.length - topNew.length} more in the attached report.` : ""
      ].filter((line, i) => i === 0 || line)
    : [];
  const newPreviewHtml = topNew.length
    ? `
      <div style="margin-top: 20px;">
        <div style="font-size: 12px; font-weight: 700; letter-spacing: 0.8px; text-transform: uppercase; color: #8A5A12; margin-bottom: 8px;">
          New Cards Found (${newEventsList.length})
        </div>
        <ul style="margin: 0; padding-left: 18px; color: #303B35; font-size: 13.5px;">
          ${topNew.map(ev => `
            <li style="margin-bottom: 6px;">
              <strong>${escapeHtmlEmail(ev.title || "Untitled event")}</strong>
              <span style="color: #59645D;">— ${escapeHtmlEmail(ev.date || "Date not listed")}${ev.pageLocation ? ` · ${escapeHtmlEmail(ev.pageLocation)}` : ""}</span>
            </li>
          `).join("")}
        </ul>
        ${newEventsList.length > topNew.length
          ? `<p style="margin: 8px 0 0; font-size: 12.5px; color: #59645D;">Showing ${topNew.length} of ${newEventsList.length}. See the attachment for the complete list.</p>`
          : ""}
      </div>`
    : "";

  const soonEvents = (results.events || []).filter(event => event.endingSoon);
  const soonCount = soonEvents.length;
  const topSoon = soonEvents.slice(0, 8);
  const soonPreviewText = topSoon.length
    ? [
        "",
        `EVENTS ENDING SOON: WITHIN ${ENDING_SOON_DAYS} DAYS (${soonCount})`,
        ...topSoon.map((ev, i) => `${i + 1}. ${ev.title || "Untitled event"} — ${ev.date || "Date not listed"} · ${describeEndsIn(ev.endsInDays)}${ev.pageLocation ? ` (${ev.pageLocation})` : ""}`),
        soonCount > topSoon.length ? `...and ${soonCount - topSoon.length} more in the attached report.` : ""
      ].filter((line, i) => i === 0 || line)
    : [];
  const soonPreviewHtml = topSoon.length
    ? `
      <div style="margin-top: 20px;">
        <div style="font-size: 12px; font-weight: 700; letter-spacing: 0.8px; text-transform: uppercase; color: #5B3480; margin-bottom: 8px;">
          Events Ending Soon: Within ${ENDING_SOON_DAYS} Days (${soonCount})
        </div>
        <ul style="margin: 0; padding-left: 18px; color: #303B35; font-size: 13.5px;">
          ${topSoon.map(ev => `
            <li style="margin-bottom: 6px;">
              <strong>${escapeHtmlEmail(ev.title || "Untitled event")}</strong>
              <span style="color: #59645D;">— ${escapeHtmlEmail(ev.date || "Date not listed")}${ev.pageLocation ? ` · ${escapeHtmlEmail(ev.pageLocation)}` : ""}</span>
              <span style="display: inline-block; margin-left: 4px; padding: 1px 8px; border-radius: 999px; background: #F4EEF8; border: 1px solid #D9C8E6; color: #5B3480; font-size: 12px; font-weight: 700;">${escapeHtmlEmail(describeEndsIn(ev.endsInDays))}</span>
            </li>
          `).join("")}
        </ul>
        ${soonCount > topSoon.length
          ? `<p style="margin: 8px 0 0; font-size: 12.5px; color: #59645D;">Showing ${topSoon.length} of ${soonCount}. See the attachment for the complete list.</p>`
          : ""}
      </div>`
    : "";

  const topBroken = brokenEvents.slice(0, 5);
  const brokenPreviewText = topBroken.length
    ? [
        "",
        `BROKEN REGISTRATION LINKS (${brokenEvents.length})`,
        ...topBroken.map((ev, i) => `${i + 1}. ${ev.title || "Untitled event"} — ${describeLinkProblem(ev)} ${ev.registrationUrl || ""}`.trim()),
        brokenEvents.length > topBroken.length ? `...and ${brokenEvents.length - topBroken.length} more in the attached report.` : ""
      ].filter((line, i) => i === 0 || line)
    : [];
  const brokenPreviewHtml = topBroken.length
    ? `
      <div style="margin-top: 20px;">
        <div style="font-size: 12px; font-weight: 700; letter-spacing: 0.8px; text-transform: uppercase; color: #9D3029; margin-bottom: 8px;">
          Broken Registration Links (${brokenEvents.length})
        </div>
        <ul style="margin: 0; padding-left: 18px; color: #303B35; font-size: 13.5px;">
          ${topBroken.map(ev => `
            <li style="margin-bottom: 8px;">
              <strong>${escapeHtmlEmail(ev.title || "Untitled event")}</strong><br>
              <span style="color: #9D3029;">${escapeHtmlEmail(describeLinkProblem(ev))}</span>
              ${ev.registrationUrl ? `<br><a href="${escapeHtmlEmail(ev.registrationUrl)}" style="color: #00573D; font-size: 12.5px; word-break: break-all;">${escapeHtmlEmail(ev.registrationUrl)}</a>` : ""}
            </li>
          `).join("")}
        </ul>
      </div>`
    : "";

  const actions = [];
  if (results.expired > 0) actions.push(`Review the ${results.expired} expired listing(s) and archive or update them.`);
  if (soonCount) actions.push(`Plan replacements for the ${soonCount} event(s) ending in the next ${ENDING_SOON_DAYS} days.`);
  if (newEventsList.length) actions.push(`Check the ${newEventsList.length} new card(s) for correct dates, venues and links.`);
  if (brokenEvents.length) actions.push(`Fix or replace the ${brokenEvents.length} broken registration link(s).`);
  const needsAction = results.expired > 0 || brokenEvents.length > 0;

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
      ].filter((line, i) => i === 0 || line)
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

  const changesSubject = (newCount > 0 ? ` · ${newCount} New Card${newCount === 1 ? "" : "s"}` : "")
    + (soonCount > 0 ? ` · ${soonCount} Ending Soon` : "");
  const subject = results.expired > 0
    ? `Event Audit Summary: ${results.expired} Expired (${results.total} Total)${changesSubject} · ${runDt.toFormat("MMM d, yyyy")}`
    : `Event Audit Summary: All Clear (${results.total} Scanned)${changesSubject} · ${runDt.toFormat("MMM d, yyyy")}`;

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
    `• Report File    : ${fileName} (${formatBadge}) — ${fileContents}`,
    "",
    "RESULTS BREAKDOWN",
    `• Total Listings : ${results.total}`,
    `• Expired        : ${results.expired}`,
    `• Upcoming       : ${results.upcoming}${soonCount ? ` (${soonCount} ending within ${ENDING_SOON_DAYS} days)` : ""}`,
    `• New cards      : ${newCount}`,
    `• Broken links   : ${linkIssues}${notCheckedCount ? ` (${notCheckedCount} not checked: the website blocks automated checks)` : ""}`,
    ...changesEmail.text,
    ...newPreviewText,
    ...soonPreviewText,
    ...brokenPreviewText,
    ...expiredPreviewText,
    "",
    actions.length
      ? `Recommended Actions:\n${actions.map(action => `  - ${action}`).join("\n")}`
      : "Recommended Action: Nothing needs attention. No expired listings, new cards or broken links were found.",
    ...(reportLink ? ["", `Open the full report in the app: ${reportLink}`] : []),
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
              <td style="width: 25%; background: #F7F9F7; border: 1px solid #D9E2DB; border-radius: 10px; padding: 12px 6px; text-align: center;">
                <div style="font-size: 11px; font-weight: 700; text-transform: uppercase; color: #59645D;">Total</div>
                <div style="font-size: 22px; font-weight: 700; color: #084726; margin-top: 2px;">${results.total}</div>
              </td>
              <td style="width: 25%; background: #FBEEEC; border: 1px solid #EBCDC8; border-radius: 10px; padding: 12px 6px; text-align: center;">
                <div style="font-size: 11px; font-weight: 700; text-transform: uppercase; color: #9D3029;">Expired</div>
                <div style="font-size: 22px; font-weight: 700; color: #9D3029; margin-top: 2px;">${results.expired}</div>
              </td>
              <td style="width: 25%; background: #EAF4EC; border: 1px solid #CDE2D2; border-radius: 10px; padding: 12px 6px; text-align: center;">
                <div style="font-size: 11px; font-weight: 700; text-transform: uppercase; color: #17633D;">Upcoming</div>
                <div style="font-size: 22px; font-weight: 700; color: #17633D; margin-top: 2px;">${results.upcoming}</div>
                ${soonCount ? `<div style="margin-top: 3px; font-size: 11px; font-weight: 700; color: #5B3480;">${soonCount} ending soon</div>` : ""}
              </td>
              <td style="width: 25%; background: #FBF5E9; border: 1px solid #E3C58C; border-radius: 10px; padding: 12px 6px; text-align: center;">
                <div style="font-size: 11px; font-weight: 700; text-transform: uppercase; color: #8A5A12;">New Cards</div>
                <div style="font-size: 22px; font-weight: 700; color: #8A5A12; margin-top: 2px;">${newCount}</div>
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
            <div style="margin-bottom: 6px;">
              <strong style="color: #084726;">Broken Registration Links:</strong>
              <span style="color: ${linkIssues > 0 ? "#9D3029" : "#46534B"}; font-weight: ${linkIssues > 0 ? 700 : 400};">${linkIssues}</span>
              ${notCheckedCount ? `<span style="color: #8A6A2B;"> · ${notCheckedCount} not checked (the website blocks automated checks)</span>` : ""}
            </div>
            <div>
              <strong style="color: #084726;">Attached Report:</strong> ${escapeHtmlEmail(fileName)} (${escapeHtmlEmail(formatBadge)})
              <div style="margin-top: 2px; font-size: 12px; color: #59645D;">Includes ${escapeHtmlEmail(fileContents)}.</div>
            </div>
          </div>

          ${changesEmail.html}

          ${newPreviewHtml}

          ${soonPreviewHtml}

          ${brokenPreviewHtml}

          ${expiredPreviewHtml}

          <div style="margin-top: 20px; padding: 12px 14px; border-radius: 8px; border-left: 4px solid ${needsAction ? "#A9362F" : "#00573D"}; background: ${needsAction ? "#FFF8F7" : "#F1FAF4"}; font-size: 13px; color: ${needsAction ? "#9D3029" : "#084726"}; font-weight: 600;">
            ${
              actions.length
                ? `${needsAction ? "Action Needed" : "To Review"}:<ul style="margin: 6px 0 0; padding-left: 18px; font-weight: 500;">${actions.map(action => `<li style="margin-bottom: 3px;">${escapeHtmlEmail(action)}</li>`).join("")}</ul>`
                : "All clear: no expired listings, new cards or broken registration links were found."
            }
          </div>

          ${reportLink ? `
          <div style="margin-top: 22px; text-align: center;">
            <a href="${escapeHtmlEmail(reportLink)}" style="display: inline-block; padding: 11px 22px; border-radius: 999px; background: #00573D; color: #FFFFFF; font-size: 14px; font-weight: 700; text-decoration: none;">
              Open Full Report in the App
            </a>
          </div>` : ""}
        </div>

        <div style="background: #F7F9F7; border-top: 1px solid #D9E2DB; padding: 14px 26px; font-size: 12px; color: #6B756E;">
          This is an automated report from the <strong>Events Content Monitor</strong>. Replies to this message may not be monitored.
        </div>
      </div>
    </div>
  `;

  const sentRecipients = [];
  const notDelivered = [];
  const deadlineMs = Date.now() + 150000; // keep well inside the 300 s function limit

  for (const recipient of recipients) {
    const result = await sendMailWithRetry(transporter, {
      from: process.env.EMAIL_FROM || process.env.SMTP_USER,
      to: recipient,
      subject,
      text: textBody,
      html: htmlBody,
      attachments: [{
        filename: fileName,
        content: attachment
      }]
    }, recipient, deadlineMs);

    if (result.ok) {
      sentRecipients.push(recipient);
      console.log(`Email report sent successfully to ${recipient}`);
    } else {
      notDelivered.push({ to: recipient, error: result.error });
      console.error(`Failed to send email to ${recipient} after ${result.attempts} attempts: ${result.error}`);
    }
  }

  lastReportEmailNotDelivered = notDelivered;

  if (sentRecipients.length === 0) {
    const reasons = notDelivered.map(n => `${n.to}: ${n.error}`).join("; ");
    throw new Error(`Failed to send email report to all configured recipients. Mail server said: ${reasons}`.slice(0, 600));
  }

  return sentRecipients;
}

// Sent instead of the report when a scheduled audit could not read the
// page (for example it loaded no event cards). Nothing is attached and no
// numbers are shown, so nobody is told the events were removed.
async function emailScheduledFailure(settings, errorMessage, startedAtIso) {
  const transporter = getEmailTransporter();
  const savedRecipients = Array.isArray(settings.emails) && settings.emails.length
    ? settings.emails
    : parseEmailList(settings.email).valid;
  const { allowed: recipients } = splitByAllowedDomain(savedRecipients);
  if (!recipients.length) return [];

  const runDt = DateTime.fromISO(startedAtIso).setZone(settings.timezone);
  const startedLabel = runDt.toFormat("MMMM d, yyyy 'at' h:mm a z");
  const cadenceLabel = formatScheduleCadence(settings);
  const appBaseUrl = getAppBaseUrl();
  const nextRun = getNextRunIso(settings);
  const nextLabel = nextRun
    ? DateTime.fromISO(nextRun).setZone(settings.timezone).toFormat("MMMM d, yyyy 'at' h:mm a z")
    : "";

  const subject = `Event Audit: could not load the Events page, no report this time · ${runDt.toFormat("MMM d, yyyy")}`;

  const textBody = [
    "STANDARD PROCESS — EVENTS CONTENT MONITOR",
    "Scheduled Event Audit: Not Completed",
    "------------------------------------------------------------",
    "",
    "Hello Team,",
    "",
    "The scheduled event audit could not read the Events page, so no report was created and no numbers are shown.",
    "This is usually a temporary website issue. The event listings themselves were not changed.",
    "",
    `• Monitored Page : ${settings.url}`,
    `• Started On     : ${startedLabel}`,
    `• Schedule       : ${cadenceLabel}`,
    `• Reason         : ${errorMessage}`,
    ...(nextLabel ? [`• Next Audit     : ${nextLabel}`] : []),
    "",
    "What to do: run a manual audit from the app in a few minutes to get the current report.",
    ...(appBaseUrl ? ["", `Open the app: ${appBaseUrl}`] : []),
    "",
    "Best regards,",
    "Events Content Monitor (Automated Audit System)"
  ].join("\n");

  const row = (label, value) => `
            <tr>
              <td style="padding: 6px 12px 6px 0; font-size: 13px; font-weight: 700; color: #59645D; white-space: nowrap; vertical-align: top;">${label}</td>
              <td style="padding: 6px 0; font-size: 13.5px; color: #303B35;">${value}</td>
            </tr>`;

  const htmlBody = `
    <div style="background-color: #F3F6F3; padding: 28px 14px; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif; color: #303B35;">
      <div style="max-width: 640px; margin: 0 auto; background: #FFFFFF; border: 1px solid #D9E2DB; border-radius: 14px; overflow: hidden; box-shadow: 0 8px 24px rgba(20, 50, 35, 0.06);">
        <div style="background: linear-gradient(120deg, #063B2B 0%, #00573D 100%); padding: 22px 26px; color: #FFFFFF;">
          <div style="font-size: 11px; font-weight: 700; letter-spacing: 1.5px; text-transform: uppercase; color: #C4E6B6;">
            Standard Process · Events Content Monitor
          </div>
          <h1 style="margin: 6px 0 4px; font-size: 22px; font-weight: 600; color: #FFFFFF; line-height: 1.25;">
            Scheduled Audit Not Completed
          </h1>
          <div style="font-size: 13px; color: #E3EEE6;">
            Started ${escapeHtmlEmail(startedLabel)}
          </div>
        </div>

        <div style="padding: 24px 26px;">
          <p style="margin: 0 0 12px; font-size: 14.5px; line-height: 1.6;">Hello Team,</p>
          <div style="margin: 0 0 18px; padding: 14px 16px; background: #FBF5E9; border: 1px solid #E8D3AE; border-left: 4px solid #C2872B; border-radius: 10px; font-size: 14px; line-height: 1.6; color: #5A4520;">
            <strong>The scheduled event audit could not read the Events page</strong>, so no report was created and no numbers are shown.
            This is usually a temporary website issue. The event listings themselves were not changed.
          </div>
          <table role="presentation" style="border-collapse: collapse; margin: 0 0 18px;">
            ${row("Monitored page", `<a href="${escapeHtmlEmail(settings.url)}" style="color: #00573D;">${escapeHtmlEmail(settings.url)}</a>`)}
            ${row("Started on", escapeHtmlEmail(startedLabel))}
            ${row("Schedule", escapeHtmlEmail(cadenceLabel))}
            ${row("Reason", escapeHtmlEmail(errorMessage))}
            ${nextLabel ? row("Next audit", escapeHtmlEmail(nextLabel)) : ""}
          </table>
          <p style="margin: 0 0 18px; font-size: 14px; line-height: 1.6; color: #46534B;">
            <strong>What to do:</strong> run a manual audit from the app in a few minutes to get the current report.
          </p>
          ${appBaseUrl ? `<a href="${escapeHtmlEmail(appBaseUrl)}" style="display: inline-block; background: #00573D; color: #FFFFFF; text-decoration: none; font-weight: 600; font-size: 14px; padding: 10px 18px; border-radius: 8px;">Open the app</a>` : ""}
        </div>

        <div style="background: #F7F9F7; border-top: 1px solid #D9E2DB; padding: 14px 26px; font-size: 12px; color: #6B756E;">
          This is an automated message from the <strong>Events Content Monitor</strong>. Replies to this message may not be monitored.
        </div>
      </div>
    </div>
  `;

  const sentRecipients = [];
  for (const recipient of recipients) {
    const result = await sendMailWithRetry(transporter, {
      from: process.env.EMAIL_FROM || process.env.SMTP_USER,
      to: recipient,
      subject,
      text: textBody,
      html: htmlBody
    }, recipient, Date.now() + 90000);
    if (result.ok) {
      sentRecipients.push(recipient);
      console.log(`Audit-not-completed email sent to ${recipient}`);
    } else {
      console.error(`Failed to send audit-not-completed email to ${recipient}: ${result.error}`);
    }
  }
  return sentRecipients;
}

/* =========================================================
   SCHEDULED SCAN STATE HELPERS
   Locally: node-cron + memory/file.
   On Vercel: Supabase is the only source of truth, because every request
   can land on a different (short-lived) function instance.
========================================================= */

// A scheduled run that has been "running" longer than this was killed by
// the Vercel time limit (or a crash) and must not lock the UI forever.
const STALE_RUNNING_MS = 6 * 60 * 1000;

// How late a cron ping may arrive and still start the scheduled run.
// GitHub Actions schedules are often delayed by 5–30 minutes.
const SCHEDULE_GRACE_MINUTES = Math.max(
  15,
  Number(process.env.SCHEDULE_GRACE_MINUTES || 180)
);

function assertStateStoreAvailable() {
  if (IS_VERCEL && !pgPool) {
    throw new Error(
      "No database connection is configured on Vercel, so schedules cannot be saved or run. Add SUPABASE_DB_URL (or POSTGRES_URL) for the Production environment in Vercel > Settings > Environment Variables, then redeploy. Open /api/health to check."
    );
  }
}

async function loadSavedSchedule() {
  if (pgPool) {
    savedSchedule = await loadMonitorState("saved_schedule");
  }
  return savedSchedule;
}

async function loadLatestScheduledScan() {
  let latest = latestScheduledScan;

  if (pgPool) {
    latest = await loadMonitorState("latest_scheduled_scan");
  }

  if (
    latest?.status === "running" &&
    !scheduledScanRunning &&
    Date.now() - Date.parse(latest.startedAt) > STALE_RUNNING_MS
  ) {
    latest = {
      ...latest,
      status: "failed",
      emailSent: false,
      error: "The scheduled audit did not finish (it was stopped by the server time limit). It will run again at the next scheduled time."
    };
  }

  return latest || null;
}

async function isScheduledScanRunning() {
  if (scheduledScanRunning) return true;
  if (!IS_VERCEL) return false;
  const latest = await loadLatestScheduledScan().catch(() => null);
  return latest?.status === "running";
}

/**
 * Returns the most recent time (Luxon DateTime, in the schedule's time zone)
 * at which the schedule should have run, at or before `now`.
 */
function getLatestOccurrence(schedule, now = DateTime.now()) {
  const zoned = now.setZone(schedule.timezone);
  if (!zoned.isValid) return null;

  const [hour, minute] = String(schedule.time || "").split(":").map(Number);
  if (!Number.isInteger(hour) || !Number.isInteger(minute)) return null;

  const atTime = dt => dt.set({ hour, minute, second: 0, millisecond: 0 });

  if (schedule.frequency === "daily") {
    let candidate = atTime(zoned);
    if (candidate > zoned) candidate = atTime(zoned.minus({ days: 1 }));
    return candidate;
  }

  if (schedule.frequency === "weekly") {
    const cronDay = Number(schedule.dayOfWeek); // 0 = Sunday (cron style)
    const luxonDay = cronDay === 0 ? 7 : cronDay; // Luxon: 1 = Monday ... 7 = Sunday
    let candidate = atTime(zoned.minus({ days: (zoned.weekday - luxonDay + 7) % 7 }));
    if (candidate > zoned) candidate = atTime(candidate.minus({ weeks: 1 }));
    return candidate;
  }

  if (schedule.frequency === "monthly") {
    const day = Number(schedule.dayOfMonth) || 1;
    const inMonth = monthStart =>
      atTime(monthStart.set({ day: Math.min(day, monthStart.daysInMonth) }));
    let candidate = inMonth(zoned.startOf("month"));
    if (candidate > zoned) candidate = inMonth(zoned.startOf("month").minus({ months: 1 }));
    return candidate;
  }

  return null;
}

/**
 * The first scheduled time strictly after `now` (Luxon DateTime), used to
 * show "Next audit: ..." in the app.
 */
function getNextOccurrence(schedule, now = DateTime.now()) {
  for (let days = 1; days <= 32; days++) {
    const candidate = getLatestOccurrence(schedule, now.plus({ days }));
    if (candidate && candidate > now) return candidate;
  }
  return null;
}

function getNextRunIso(schedule) {
  if (!schedule) return null;
  try {
    return getNextOccurrence(schedule)?.toUTC().toISO() || null;
  } catch {
    return null;
  }
}

let lastLocalClaim = null;

async function claimOccurrence(occurrenceKey) {
  if (pgPool) {
    return claimScheduledOccurrence(occurrenceKey);
  }
  if (lastLocalClaim === occurrenceKey) return false;
  lastLocalClaim = occurrenceKey;
  return true;
}

/* =========================================================
   SCHEDULED SCAN RUNNER
========================================================= */

/* =========================================================
   AUDIT HISTORY AND "CHANGES SINCE LAST AUDIT"
   Every manual and scheduled audit is saved (Supabase, or SQLite locally)
   and compared with the previous audit of the same page.
========================================================= */

const AUDIT_HISTORY_LIMIT = Math.max(5, Number(process.env.AUDIT_HISTORY_LIMIT || 10));
const CHANGE_ITEM_LIMIT = 25;
const CHANGE_TYPES = ["newEvents", "removedEvents", "newlyExpired", "linksBroken", "linksFixed"];

function isHistoryAvailable() {
  return Boolean(pgPool || db);
}

// Identifies "the same event" across audits. The card index is left out on
// purpose: it shifts whenever an event is added or removed above it.
// Top-of-page cards have been saved with no location, with "Upcoming Events"
// and now with "Featured Events". They are the same place on the page.
const FEATURED_LOCATION = "Featured Events";
const FEATURED_LOCATION_ALIASES = new Set(["", "upcoming events", "featured events"]);

function normalizePageLocation(location) {
  const value = String(location || "").trim();
  return FEATURED_LOCATION_ALIASES.has(value.toLowerCase().replace(/\s+/g, " ")) ? FEATURED_LOCATION : value;
}

// Gives old saved audits the same "Featured Events" name, for the
// dashboard, exports and emails.
function withNormalizedLocations(results) {
  if (!results || !Array.isArray(results.events)) return results;
  return {
    ...results,
    events: results.events.map(event => {
      const pageLocation = normalizePageLocation(event.pageLocation || event.location);
      return { ...event, pageLocation, location: pageLocation };
    })
  };
}

// "Ending soon": still upcoming, and its end time is within ENDING_SOON_DAYS
// after the audit ran. Worked out from the audit time, so an old report
// reads the same when it is opened later.
const ENDING_SOON_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

function describeEndsIn(days) {
  return days <= 1 ? "Ends within a day" : `Ends in ${days} days`;
}

function withEndingSoon(results) {
  if (!results || !Array.isArray(results.events)) return results;
  const auditTime = new Date(results.scannedAt || Date.now()).getTime();
  let count = 0;
  const events = results.events.map(event => {
    const end = event.eventEndUtc ? new Date(event.eventEndUtc).getTime() : NaN;
    const msLeft = end - auditTime;
    const endingSoon = event.status !== "expired" && Number.isFinite(msLeft) && msLeft > 0 && msLeft <= ENDING_SOON_DAYS * DAY_MS;
    if (!endingSoon) {
      const { endingSoon: _a, endsInDays: _b, ...rest } = event;
      return rest;
    }
    count += 1;
    return { ...event, endingSoon: true, endsInDays: Math.max(1, Math.ceil(msLeft / DAY_MS)) };
  });
  return { ...results, events, endingSoon: count, endingSoonDays: ENDING_SOON_DAYS };
}

// Every saved or fresh result goes through this before it is shown,
// exported or emailed.
function prepareResults(results) {
  return withEndingSoon(withNormalizedLocations(results));
}

function getChangeKey(event) {
  return [event.title, event.date, event.venue, normalizePageLocation(event.pageLocation)]
    .map(part => String(part || "").trim().toLowerCase().replace(/\s+/g, " "))
    .join("|");
}

function summarizeChangedEvent(event) {
  return {
    title: event.title || "Untitled event",
    date: event.date || "",
    pageLocation: event.pageLocation || "",
    registrationUrl: event.registrationUrl || ""
  };
}

function countLinkIssues(events) {
  return (events || []).filter(event => event.registrationLinkValid === false).length;
}

/**
 * Compares this audit with the previous one and tags each event with
 * changeTags (new, newly-expired, link-broken, link-fixed).
 */
function computeAuditChanges(previous, results) {
  const events = Array.isArray(results.events) ? results.events : [];

  for (const event of events) {
    event.changeTags = [];
  }

  if (!previous) {
    return { firstAudit: true, comparedTo: null, counts: null, totalChanges: 0, items: null, warning: null };
  }

  const previousEvents = Array.isArray(previous.events) ? previous.events : [];
  const previousByKey = new Map();
  for (const event of previousEvents) {
    const key = getChangeKey(event);
    if (!previousByKey.has(key)) previousByKey.set(key, event);
  }

  const counts = Object.fromEntries(CHANGE_TYPES.map(type => [type, 0]));
  const items = Object.fromEntries(CHANGE_TYPES.map(type => [type, []]));
  const record = (type, event) => {
    counts[type] += 1;
    if (items[type].length < CHANGE_ITEM_LIMIT) items[type].push(summarizeChangedEvent(event));
  };

  const currentKeys = new Set();

  for (const event of events) {
    const key = getChangeKey(event);
    currentKeys.add(key);
    const before = previousByKey.get(key);

    if (!before) {
      event.changeTags.push("new");
      record("newEvents", event);
      continue;
    }

    if (before.status !== "expired" && event.status === "expired") {
      event.changeTags.push("newly-expired");
      record("newlyExpired", event);
    }

    if (before.registrationLinkValid !== false && event.registrationLinkValid === false) {
      event.changeTags.push("link-broken");
      record("linksBroken", event);
    } else if (before.registrationLinkValid === false && event.registrationLinkValid === true) {
      event.changeTags.push("link-fixed");
      record("linksFixed", event);
    }
  }

  for (const [key, event] of previousByKey) {
    if (!currentKeys.has(key)) record("removedEvents", event);
  }

  // A sudden drop in cards usually means the page did not load fully or its
  // layout changed, not that half the events were removed.
  let warning = null;
  if (previousEvents.length >= 20 && events.length < previousEvents.length * 0.5) {
    warning = `Only ${events.length} event cards were found, far fewer than usual (about ${previousEvents.length}). Part of the page may not have loaded, or its layout may have changed.`;
  }

  return {
    firstAudit: false,
    comparedTo: { runId: previous.id, scannedAt: previous.scannedAt },
    counts,
    totalChanges: Object.values(counts).reduce((sum, value) => sum + value, 0),
    items,
    warning
  };
}

// The fields needed to compare audits, so the full previous report
// (about 0.5 MB) does not have to be loaded.
const CHANGE_FIELDS = ["title", "date", "venue", "pageLocation", "status", "registrationLinkValid", "registrationUrl"];

async function loadPreviousAudit(pageUrl) {
  if (pgPool) {
    await initSupabaseSchema();
    const fieldsSql = CHANGE_FIELDS.map(field => `'${field}', e->'${field}'`).join(", ");
    const res = await dbQuery(
      `
        SELECT r.id, r.scanned_at,
          (SELECT COALESCE(jsonb_agg(jsonb_build_object(${fieldsSql})), '[]'::jsonb)
           FROM jsonb_array_elements(r.results->'events') AS e) AS events
        FROM audit_runs r
        WHERE r.page_url = $1 AND r.total > 0
        ORDER BY r.created_at DESC, r.id DESC
        LIMIT 1
      `,
      [pageUrl]
    );
    const row = res.rows[0];
    return row
      ? { id: Number(row.id), scannedAt: new Date(row.scanned_at).toISOString(), events: row.events || [] }
      : null;
  }

  if (db) {
    const row = db.prepare(
      `SELECT id, scanned_at, results FROM audit_runs WHERE page_url = ? AND total > 0 ORDER BY id DESC LIMIT 1`
    ).get(pageUrl);
    if (!row) return null;
    const parsed = JSON.parse(row.results);
    return { id: row.id, scannedAt: row.scanned_at, events: parsed.events || [] };
  }

  return null;
}

async function insertAuditRun(kind, results) {
  const values = {
    kind,
    scannedAt: results.scannedAt,
    pageUrl: results.pageUrl,
    total: results.total || 0,
    expired: results.expired || 0,
    upcoming: results.upcoming || 0,
    linkIssues: results.linkIssues || 0,
    changes: JSON.stringify(results.changes || null),
    results: JSON.stringify(results)
  };

  if (pgPool) {
    await initSupabaseSchema();
    const res = await dbQuery(
      `
        INSERT INTO audit_runs (scanned_at, kind, page_url, total, expired, upcoming, link_issues, changes, results)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb)
        RETURNING id
      `,
      [values.scannedAt, kind, values.pageUrl, values.total, values.expired, values.upcoming, values.linkIssues, values.changes, values.results]
    );
    await dbQuery(
      `DELETE FROM audit_runs WHERE id NOT IN (SELECT id FROM audit_runs ORDER BY created_at DESC, id DESC LIMIT $1)`,
      [AUDIT_HISTORY_LIMIT]
    );
    return Number(res.rows[0].id);
  }

  if (db) {
    const info = db.prepare(`
      INSERT INTO audit_runs (created_at, scanned_at, kind, page_url, total, expired, upcoming, link_issues, changes, results)
      VALUES (@createdAt, @scannedAt, @kind, @pageUrl, @total, @expired, @upcoming, @linkIssues, @changes, @results)
    `).run({ ...values, createdAt: new Date().toISOString() });
    db.prepare(
      `DELETE FROM audit_runs WHERE id NOT IN (SELECT id FROM audit_runs ORDER BY id DESC LIMIT ?)`
    ).run(AUDIT_HISTORY_LIMIT);
    return Number(info.lastInsertRowid);
  }

  return null;
}

function toHistorySummary(row, changes, newItems) {
  const parsedChanges = typeof changes === "string" ? JSON.parse(changes || "null") : changes;
  const newCards = (Array.isArray(newItems) ? newItems : parsedChanges?.items?.newEvents) || [];
  return {
    id: Number(row.id),
    createdAt: new Date(row.created_at).toISOString(),
    scannedAt: row.scanned_at ? new Date(row.scanned_at).toISOString() : null,
    kind: row.kind,
    pageUrl: row.page_url,
    total: Number(row.total) || 0,
    expired: Number(row.expired) || 0,
    upcoming: Number(row.upcoming) || 0,
    linkIssues: Number(row.link_issues) || 0,
    // Saved from this version on; older audits have no count (null).
    endingSoon: row.ending_soon === null || row.ending_soon === undefined ? null : Number(row.ending_soon) || 0,
    changes: parsedChanges
      ? {
          firstAudit: Boolean(parsedChanges.firstAudit),
          counts: parsedChanges.counts || null,
          totalChanges: parsedChanges.totalChanges || 0,
          warning: parsedChanges.warning || null,
          // New cards with where they appear (first 25), for the Latest audit card
          newCards: newCards.map(item => ({
            title: item.title || "Untitled event",
            date: item.date || "",
            pageLocation: normalizePageLocation(item.pageLocation)
          }))
        }
      : null
  };
}

async function listAuditRuns(limit = AUDIT_HISTORY_LIMIT) {
  if (pgPool) {
    await initSupabaseSchema();
    const res = await dbQuery(
      `
        SELECT id, created_at, scanned_at, kind, page_url, total, expired, upcoming, link_issues,
          CASE WHEN jsonb_typeof(changes) = 'object' THEN changes - 'items' END AS changes,
          CASE WHEN jsonb_typeof(changes) = 'object' THEN changes->'items'->'newEvents' END AS new_items,
          results->'endingSoon' AS ending_soon
        FROM audit_runs
        ORDER BY created_at DESC, id DESC
        LIMIT $1
      `,
      [limit]
    );
    return res.rows.map(row => toHistorySummary(row, row.changes, row.new_items));
  }

  if (db) {
    return db.prepare(`
      SELECT id, created_at, scanned_at, kind, page_url, total, expired, upcoming, link_issues, changes,
        json_extract(results, '$.endingSoon') AS ending_soon
      FROM audit_runs ORDER BY id DESC LIMIT ?
    `).all(limit).map(row => toHistorySummary(row, row.changes));
  }

  return [];
}

async function getAuditRun(id) {
  if (pgPool) {
    await initSupabaseSchema();
    const res = await dbQuery(`SELECT id, kind, results FROM audit_runs WHERE id = $1`, [id]);
    const row = res.rows[0];
    return row ? prepareResults({ ...row.results, runId: Number(row.id), kind: row.kind }) : null;
  }

  if (db) {
    const row = db.prepare(`SELECT id, kind, results FROM audit_runs WHERE id = ?`).get(id);
    return row ? prepareResults({ ...JSON.parse(row.results), runId: row.id, kind: row.kind }) : null;
  }

  return null;
}

/**
 * Adds changes, linkIssues, runId and kind to the results and saves the
 * audit to history. History problems never fail the audit itself.
 */
async function recordAuditRun(kind, results) {
  results.kind = kind;
  results.linkIssues = countLinkIssues(results.events);
  results.runId = null;

  let previous = null;
  try {
    previous = await loadPreviousAudit(results.pageUrl);
  } catch (error) {
    console.error("Could not load the previous audit for comparison:", error.message);
  }

  results.changes = computeAuditChanges(previous, results);

  if (!isHistoryAvailable()) return null;

  try {
    results.runId = await insertAuditRun(kind, results);
  } catch (error) {
    console.error("Could not save the audit to history:", error.message);
  }

  return results.runId;
}

// Full results of the latest scheduled audit, so the app can show them
// with "View Report". Kept in memory locally and in Supabase on Vercel.
let latestScheduledResults = null;

async function saveScheduledResults(results, meta) {
  latestScheduledResults = {
    ...results,
    scheduledFor: meta.occurrence || null,
    trigger: meta.trigger || "cron"
  };
  await saveMonitorState("latest_scheduled_results", latestScheduledResults);
}

async function loadScheduledResults() {
  if (pgPool) {
    return loadMonitorState("latest_scheduled_results");
  }
  return latestScheduledResults;
}

async function runScheduledScan(schedule = savedSchedule, meta = {}) {
  if (!schedule || scheduledScanRunning) {
    return null;
  }

  scheduledScanRunning = true;
  const startedAt = new Date().toISOString();

  latestScheduledScan = {
    startedAt,
    completedAt: null,
    status: "running",
    emailSent: false,
    trigger: meta.trigger || "cron",
    scheduledFor: meta.occurrence || null,
    recipients: Array.isArray(schedule.emails) && schedule.emails.length
      ? schedule.emails
      : parseEmailList(schedule.email).valid,
    schedule
  };

  await saveMonitorState("latest_scheduled_scan", latestScheduledScan).catch(err =>
    console.error("Failed to save running scan state:", err.message)
  );

  console.log(
    `Scheduled event scan started at ${startedAt} for ${schedule.url} (${schedule.frequency} at ${schedule.time} ${schedule.timezone}).`
  );

  let resultsAvailable = false;
  let scanSummary = null;

  lastReportEmailNotDelivered = [];
  let scanFinished = false;
  // New manual audits are already refused (running state saved above); let one
  // that is mid-way finish first. The timing below starts after this wait.
  await waitForManualScan().catch(() => {});
  const scanStartedMs = Date.now();
  let scanResults = null;
  let scanDurationMs = null;

  try {
    const results = await scanPage(schedule.url);
    scanFinished = true;
    scanDurationMs = Date.now() - scanStartedMs;
    scanResults = results;
    await recordAuditRun("scheduled", results);
    scanSummary = {
      total: results.total,
      expired: results.expired,
      upcoming: results.upcoming,
      linkIssues: results.linkIssues,
      pageUrl: results.pageUrl,
      scannedAt: results.scannedAt,
      runId: results.runId,
      totalChanges: results.changes?.totalChanges ?? 0,
      changeCounts: results.changes?.counts || null
    };

    // Save the results before emailing, so they can be viewed in the app
    // even if the email step fails.
    try {
      await saveScheduledResults(results, meta);
      resultsAvailable = true;
    } catch (err) {
      console.error("Failed to save scheduled audit results:", err.message);
    }

    const recipients = await emailScheduledReport(schedule, results);
    const completedAt = new Date().toISOString();

    latestScheduledScan = {
      startedAt,
      completedAt,
      status: "completed",
      emailSent: true,
      trigger: meta.trigger || "cron",
      scheduledFor: meta.occurrence || null,
      recipients,
      summary: scanSummary,
      resultsAvailable,
      diagnostics: results.diagnostics,
      schedule
    };

    console.log(
      `Scheduled scan completed. ${results.total} cards scanned. Report sent to ${recipients.join(", ")}.`
    );

    await logActivity("audit", {
      ...auditLogData("scheduled", "completed", results, scanStartedMs, scanDurationMs),
      scheduledFor: meta.occurrence || null,
      trigger: meta.trigger || "cron",
      emailStatus: "sent",
      emailsSent: recipients.length,
      ...(lastReportEmailNotDelivered.length ? { emailNotDelivered: lastReportEmailNotDelivered } : {})
    });
  } catch (error) {
    // The page could not be read: tell the recipients instead of sending a
    // report with wrong (empty) numbers, or nothing at all.
    let failureRecipients = [];
    if (!scanFinished) {
      try {
        failureRecipients = await emailScheduledFailure(schedule, error.message, startedAt);
      } catch (mailError) {
        console.error("Could not send the audit-not-completed email:", mailError.message);
      }
    }

    latestScheduledScan = {
      startedAt,
      completedAt: new Date().toISOString(),
      status: "failed",
      emailSent: false,
      failureNoticeSentTo: failureRecipients,
      trigger: meta.trigger || "cron",
      scheduledFor: meta.occurrence || null,
      error: error.message,
      summary: scanSummary,
      resultsAvailable,
      schedule
    };

    console.error(
      "Scheduled scan failed:",
      error.message
    );

    // The audit itself finished but the email failed: log the audit as
    // completed with a failed email. Otherwise the audit failed.
    await logActivity("audit", scanFinished && scanResults
      ? {
          ...auditLogData("scheduled", "completed", scanResults, scanStartedMs, scanDurationMs),
          scheduledFor: meta.occurrence || null,
          trigger: meta.trigger || "cron",
          emailStatus: "failed",
          emailsSent: 0,
          error: String(error.message || "").slice(0, 300)
        }
      : {
          kind: "scheduled",
          status: "failed",
          scheduledFor: meta.occurrence || null,
          trigger: meta.trigger || "cron",
          durationMs: Date.now() - scanStartedMs,
          emailStatus: failureRecipients.length ? "failure-notice" : "none",
          emailsSent: failureRecipients.length,
          error: String(error.message || "").slice(0, 300)
        });
  } finally {
    scheduledScanRunning = false;
  }

  await saveMonitorState("latest_scheduled_scan", latestScheduledScan).catch(err =>
    console.error("Failed to save scan state:", err.message)
  );

  return latestScheduledScan;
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
   ACTIVATE SCHEDULE (LOCAL node-cron; ON VERCEL THE CRON ENDPOINT IS USED)
========================================================= */

// The local timer claims the scheduled time in the same database as the
// live cron trigger, so a local server that shares the live database can
// never send a second report for a scheduled time that already ran.
async function runLocalScheduledScan(settings) {
  // node-cron can fire a few ms before the minute: look slightly ahead so
  // the key matches the one the live trigger uses for this scheduled time.
  const occurrence = getLatestOccurrence(settings, DateTime.now().plus({ seconds: 30 }));
  if (!occurrence) {
    console.warn("Local scheduled scan skipped: could not work out the scheduled time.");
    return;
  }
  const occurrenceKey = occurrence.toUTC().toISO();
  if (!(await claimOccurrence(occurrenceKey))) {
    console.log(`Local scheduled scan skipped: the scheduled time ${occurrenceKey} was already started elsewhere.`);
    return;
  }
  await runScheduledScan(settings, { trigger: "node-cron", occurrence: occurrenceKey });
}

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
      runLocalScheduledScan(settings).catch(error =>
        console.error("Local scheduled scan could not start:", error.message)
      );
    },
    {
      timezone: settings.timezone,
      // A busy audit can freeze this process for a moment; allow the timer to
      // be up to a minute late instead of skipping the run (default is 1 s).
      // The scheduled-time claim still stops a run from happening twice.
      missedExecutionTolerance: 60000
    }
  );

  console.log(
    `Scheduled scan activated: ${expression} (${settings.timezone})`
  );
}

/* =========================================================
   CRON ENDPOINT (CALLED EVERY FEW MINUTES BY AN EXTERNAL PINGER,
   e.g. cron-job.org, or the GitHub Actions workflow)
   Runs the saved schedule only when it is due, and only once per
   scheduled time. Protected by the CRON_SECRET bearer token.

   By default it answers immediately and runs the audit in the
   background (Vercel keeps the function alive via waitUntil), because
   free pingers give up after ~30s and an audit takes ~50s.
   Add ?wait=1 to wait for the result instead.
========================================================= */

let vercelWaitUntil = null;
try {
  ({ waitUntil: vercelWaitUntil } = require("@vercel/functions"));
} catch {
  vercelWaitUntil = null;
}

function runInBackground(promise) {
  const safe = Promise.resolve(promise).catch(error =>
    console.error("Background scheduled audit failed:", error)
  );
  if (IS_VERCEL && vercelWaitUntil) {
    vercelWaitUntil(safe);
  }
  return safe;
}

function isAuthorizedCronRequest(req) {
  const secret = process.env.CRON_SECRET || "";
  if (!secret) return false;
  const provided = Buffer.from(String(req.get("authorization") || ""));
  const expected = Buffer.from(`Bearer ${secret}`);
  return provided.length === expected.length && crypto.timingSafeEqual(provided, expected);
}

// Remember when the trigger last called us, so the UI can warn when
// scheduled audits cannot run because nothing is triggering them.
async function recordTriggerCheck(result) {
  await saveMonitorState("scheduler_last_check", {
    at: new Date().toISOString(),
    ...result
  }).catch(error => console.error("Could not record trigger check:", error.message));
}

app.all("/api/cron/scheduled-scan", async (req, res) => {
  if (!process.env.CRON_SECRET) {
    return res.status(503).json({
      error: "CRON_SECRET is not configured on the server."
    });
  }

  if (!isAuthorizedCronRequest(req)) {
    return res.status(401).json({ error: "Unauthorized." });
  }

  const reply = async (status, body) => {
    await recordTriggerCheck({ ran: Boolean(body.ran), reason: body.reason || body.status || body.error || null });
    return res.status(status).json(body);
  };

  try {
    assertStateStoreAvailable();

    const schedule = await loadSavedSchedule();

    if (!schedule) {
      return reply(200, { ran: false, reason: "No schedule is saved." });
    }

    const flag = name => ["1", "true", "yes"].includes(String(req.query[name] || "").toLowerCase());
    const force = flag("force");
    const wait = flag("wait");
    const now = DateTime.now();
    const occurrence = getLatestOccurrence(schedule, now);
    let occurrenceKey;

    if (force) {
      occurrenceKey = `forced-${now.toUTC().toISO()}`;
    } else {
      if (!occurrence) {
        return reply(200, { ran: false, reason: "Could not work out the scheduled time." });
      }

      const savedAt = schedule.savedAt ? DateTime.fromISO(schedule.savedAt) : null;
      if (savedAt?.isValid && occurrence < savedAt) {
        return reply(200, {
          ran: false,
          reason: "Not due yet: the schedule was saved after its most recent scheduled time."
        });
      }

      const minutesLate = now.diff(occurrence, "minutes").minutes;
      if (minutesLate > SCHEDULE_GRACE_MINUTES) {
        return reply(200, {
          ran: false,
          reason: `Not due: the most recent scheduled time (${occurrence.toISO()}) was ${Math.round(minutesLate)} minutes ago.`
        });
      }

      occurrenceKey = occurrence.toUTC().toISO();
    }

    if (!(await claimOccurrence(occurrenceKey))) {
      return reply(200, {
        ran: false,
        reason: `Already started for the scheduled time ${occurrenceKey}.`
      });
    }

    const run = runScheduledScan(schedule, {
      occurrence: occurrenceKey,
      trigger: force ? "forced" : "cron"
    });

    if (!wait) {
      runInBackground(run);
      return reply(202, {
        ran: true,
        status: "started",
        scheduledFor: occurrenceKey,
        note: "The audit is running in the background; the report is emailed when it finishes."
      });
    }

    const outcome = await run;
    const failed = !outcome || outcome.status !== "completed";

    return reply(failed ? 500 : 200, {
      ran: true,
      status: outcome?.status || "skipped",
      error: outcome?.error,
      summary: outcome?.summary,
      recipients: outcome?.recipients,
      diagnostics: outcome?.diagnostics
    });
  } catch (error) {
    console.error("Cron endpoint failed:", error);
    return reply(500, { ran: false, error: error.message });
  }
});

/* =========================================================
   HEALTH / CONFIGURATION CHECK
   Shows which settings the deployment can see (never their values).
========================================================= */

app.get("/api/health", async (req, res) => {
  const database = {
    configured: Boolean(pgPool),
    variableUsed: SUPABASE_DB_URL ? DB_URL_ENV_NAME : null,
    localTestMode: LIVE_DB_IGNORED,
    connected: false,
    error: null
  };

  if (pgPool) {
    try {
      await initSupabaseSchema();
      await dbQuery("SELECT 1");
      database.connected = true;
    } catch (error) {
      database.error = error.message;
    }
  } else if (LIVE_DB_IGNORED) {
    database.error = "Local test mode: the live database is not used (set USE_LIVE_DB=true to use it). Data is kept in data/event-audit.db.";
  } else {
    database.error = `None of ${DB_URL_ENV_NAMES.join(", ")} is set for this deployment.`;
  }

  const smtpMissing = ["SMTP_HOST", "SMTP_USER", "SMTP_PASS"].filter(name => !process.env[name]);

  const checks = {
    environment: IS_VERCEL ? `vercel (${process.env.VERCEL_ENV || "unknown"})` : "local",
    nodeVersion: process.version,
    database,
    email: {
      configured: smtpMissing.length === 0,
      missing: smtpMissing
    },
    login: {
      enabled: AUTH_ENABLED
    },
    allowedEmailDomains: ALLOWED_EMAIL_DOMAINS,
    reportLinkBaseUrl: getAppBaseUrl() || null,
    auditHistory: {
      available: isHistoryAvailable(),
      limit: AUDIT_HISTORY_LIMIT
    },
    scheduledTrigger: {
      cronSecretConfigured: Boolean(process.env.CRON_SECRET),
      lastCheck: database.connected
        ? await loadMonitorState("scheduler_last_check").catch(() => null)
        : null
    }
  };

  const ok = database.connected && checks.email.configured &&
    (!IS_VERCEL || checks.scheduledTrigger.cronSecretConfigured);

  res.set("Cache-Control", "no-store");
  return res.status(ok ? 200 : 503).json({ ok, ...checks });
});

/* =========================================================
   GET CURRENT SCHEDULE & LATEST RUN
========================================================= */

app.get("/api/schedule", async (req, res) => {
  let schedule = savedSchedule;
  try {
    schedule = await loadSavedSchedule();
  } catch (err) {
    console.error("Failed to load schedule from Supabase:", err.message);
    if (IS_VERCEL) {
      return res.status(500).json({ error: `Could not load the saved schedule: ${err.message}` });
    }
  }

  const running = await isScheduledScanRunning();

  return res.json({
    enabled: Boolean(schedule),
    running,
    schedule: schedule || null,
    nextRunAt: getNextRunIso(schedule),
    allowedEmailDomains: ALLOWED_EMAIL_DOMAINS
  });
});

app.get("/api/schedule/latest", async (req, res) => {
  let latest = latestScheduledScan;
  let lastTriggerCheck = null;
  try {
    latest = await loadLatestScheduledScan();
    if (pgPool) {
      lastTriggerCheck = await loadMonitorState("scheduler_last_check");
    }
  } catch (err) {
    console.error("Failed to load latest scan from Supabase:", err.message);
  }

  res.set("Cache-Control", "no-store");
  res.json({
    running: scheduledScanRunning || latest?.status === "running",
    latest,
    // Only meaningful on Vercel, where an external pinger starts the runs.
    triggerRequired: IS_VERCEL,
    lastTriggerCheck
  });
});

// Audit history: list of past audits (newest first) and one full report.
app.get("/api/history", async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    return res.json({
      available: isHistoryAvailable(),
      limit: AUDIT_HISTORY_LIMIT,
      runs: await listAuditRuns()
    });
  } catch (error) {
    console.error("Failed to load audit history:", error.message);
    return res.status(500).json({ error: `Audit history could not be loaded: ${error.message}` });
  }
});

app.get("/api/history/:id", async (req, res) => {
  res.set("Cache-Control", "no-store");
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: "Invalid audit id." });
  }
  try {
    const run = await getAuditRun(id);
    if (!run) {
      return res.status(404).json({
        error: `Audit #${id} is no longer in the history (only the latest ${AUDIT_HISTORY_LIMIT} audits are kept).`
      });
    }
    return res.json(run);
  } catch (error) {
    console.error("Failed to load audit:", error.message);
    return res.status(500).json({ error: `The audit could not be loaded: ${error.message}` });
  }
});

// Download the report file (same file as the email attachment) for a saved audit.
function sendReportFile(res, file) {
  res.set("Cache-Control", "no-store");
  res.set("Content-Type", file.contentType);
  res.set("Content-Disposition", `attachment; filename="${file.fileName}"`);
  res.set("X-Report-Filename", file.fileName);
  return res.send(file.buffer);
}

function readExportTimezone(value) {
  const tz = String(value || "").trim();
  if (!tz) return process.env.SCHEDULE_TIMEZONE || "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return tz;
  } catch {
    return "UTC";
  }
}

app.get("/api/history/:id/export", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: "Invalid audit id." });
  }
  try {
    const run = await getAuditRun(id);
    if (!run) {
      return res.status(404).json({
        error: `Audit #${id} is no longer in the history (only the latest ${AUDIT_HISTORY_LIMIT} audits are kept).`
      });
    }
    const file = await buildReportFile(run, req.query.format, { timezone: readExportTimezone(req.query.tz) });
    await logActivity("download", { format: normalizeReportFormat(req.query.format) || "xlsx-tabs", runId: id, kind: run.kind || null });
    return sendReportFile(res, file);
  } catch (error) {
    console.error("Failed to export audit:", error.message);
    return res.status(500).json({ error: `The report could not be created: ${error.message}` });
  }
});

// Export for results that are not in the history (for example when no database is configured).
app.post("/api/export", async (req, res) => {
  const results = req.body?.results;
  if (!results || !Array.isArray(results.events)) {
    return res.status(400).json({ error: "No audit results to export." });
  }
  try {
    const file = await buildReportFile(results, req.body.format, { timezone: readExportTimezone(req.body.tz) });
    await logActivity("download", { format: normalizeReportFormat(req.body.format) || "xlsx-tabs", runId: results.runId || null, kind: results.kind || null });
    return sendReportFile(res, file);
  } catch (error) {
    console.error("Failed to export results:", error.message);
    return res.status(500).json({ error: `The report could not be created: ${error.message}` });
  }
});

// Full results of the latest scheduled audit (for "View Report").
app.get("/api/schedule/latest/results", async (req, res) => {
  try {
    const results = prepareResults(await loadScheduledResults());
    res.set("Cache-Control", "no-store");
    if (!results) {
      return res.status(404).json({
        error: "No saved results yet. They are saved from the next scheduled audit onwards."
      });
    }
    return res.json(results);
  } catch (err) {
    console.error("Failed to load scheduled audit results:", err.message);
    return res.status(500).json({
      error: `The scheduled audit results could not be loaded: ${err.message}`
    });
  }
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
    ),
    savedAt: new Date().toISOString()
  };

  const validationError = validateSchedule(settings);

  if (validationError) {
    return res.status(400).json({
      error: validationError
    });
  }

  const { blocked: blockedEmails } = splitByAllowedDomain(settings.emails);
  if (blockedEmails.length) {
    return res.status(400).json({
      error: `Reports can only be sent to approved email domains (${describeAllowedDomains()}). Remove: ${blockedEmails.join(", ")}`
    });
  }

  try {
    assertStateStoreAvailable();

    const { unverified } = await verifyEmailAddresses(settings.emails);

    if (unverified.length > 0) {
      return res.status(400).json({
        error: `Could not verify email domain(s) for: ${unverified.join(", ")}. Please check the address(es).`
      });
    }

    getCronExpression(settings);

    if (IS_VERCEL) {
      // On Vercel the schedule only exists in Supabase; fail loudly if it can't be saved.
      await saveMonitorState("saved_schedule", settings);
    } else {
      await saveMonitorState("saved_schedule", settings).catch(err =>
        console.error("Failed to persist schedule to Supabase:", err.message)
      );
    }

    saveScheduleToFile(settings);
    activateSchedule(settings);

    const smtpWarning = !hasSmtpConfig()
      ? " Note: SMTP settings are missing, so scheduled emails will not send until configured."
      : "";
    const cronWarning = IS_VERCEL && !process.env.CRON_SECRET
      ? " Note: CRON_SECRET is not set, so the scheduled trigger cannot run yet."
      : "";

    await logActivity("schedule", {
      action: "saved",
      frequency: settings.frequency,
      dayOfWeek: settings.dayOfWeek,
      dayOfMonth: settings.dayOfMonth,
      time: settings.time,
      timezone: settings.timezone,
      format: settings.format,
      recipients: settings.emails.length
    });

    return res.json({
      success: true,
      running: await isScheduledScanRunning(),
      message: `Your scheduled scan has been saved.${smtpWarning}${cronWarning}`,
      schedule: settings,
      nextRunAt: getNextRunIso(settings)
    });
  } catch (error) {
    return res.status(IS_VERCEL ? 500 : 400).json({
      error: error.message
    });
  }
});

/* =========================================================
   DISABLE SCHEDULE
========================================================= */

app.delete("/api/schedule", async (req, res) => {
  try {
    assertStateStoreAvailable();

    if (IS_VERCEL) {
      await deleteMonitorState("saved_schedule");
    } else {
      await deleteMonitorState("saved_schedule").catch(err =>
        console.error("Failed to delete schedule from Supabase:", err.message)
      );
    }
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }

  if (scheduledTask) {
    scheduledTask.stop();
    scheduledTask = null;
  }

  savedSchedule = null;

  if (!IS_VERCEL && fs.existsSync(SCHEDULE_FILE)) {
    fs.unlinkSync(SCHEDULE_FILE);
  }

  await logActivity("schedule", { action: "disabled" });

  return res.json({
    success: true,
    running: await isScheduledScanRunning(),
    message: "Scheduled scanning has been disabled."
  });
});

/* =========================================================
   ACTIVITY LOG (for the admin dashboard)
   One small row per audit, schedule change and report download. Unlike
   the audit history (latest audits only), these rows are kept, so the
   admin dashboard can count per day, week, month and year. Writing a
   row never stops an audit, email or download if it fails.
========================================================= */

const ADMIN_TZ = process.env.SCHEDULE_TIMEZONE || "Asia/Kolkata";

function auditLogData(kind, status, results, startedMs, durationMs) {
  const events = Array.isArray(results?.events) ? results.events : [];
  return {
    kind,
    status,
    runId: results?.runId ?? null,
    durationMs: durationMs ?? (startedMs ? Date.now() - startedMs : null),
    total: results?.total ?? events.length,
    expired: results?.expired ?? 0,
    upcoming: results?.upcoming ?? 0,
    newCards: results?.changes?.counts?.newEvents ?? events.filter(e => Array.isArray(e.changeTags) && e.changeTags.includes("new")).length,
    endingSoon: results?.endingSoon ?? events.filter(e => e.endingSoon).length,
    linkIssues: results?.linkIssues ?? 0
  };
}

let activityBackfillPromise = null;

async function insertActivityRow(event, data, atIso) {
  const at = atIso || new Date().toISOString();
  if (pgPool) {
    await initSupabaseSchema();
    await dbQuery(`INSERT INTO activity_log (at, event, data) VALUES ($1, $2, $3::jsonb)`, [at, event, JSON.stringify(data || {})]);
    return;
  }
  if (db) {
    db.prepare(`INSERT INTO activity_log (at, event, data) VALUES (?, ?, ?)`).run(at, event, JSON.stringify(data || {}));
  }
}

// The first time the log is used, copy in the audits still in the history,
// so the counts do not start from zero. Runs once per database.
async function ensureActivityBackfill() {
  if (!pgPool && !db) return;
  if (!activityBackfillPromise) {
    activityBackfillPromise = (async () => {
      let rows = [];
      if (pgPool) {
        await initSupabaseSchema();
        const claim = await dbQuery(
          `INSERT INTO monitor_state (state_key, payload, updated_at)
           VALUES ('activity_log_started', $1::jsonb, NOW())
           ON CONFLICT (state_key) DO NOTHING
           RETURNING state_key`,
          [JSON.stringify({ startedAt: new Date().toISOString() })]
        );
        if (!claim.rowCount) return;
        rows = (await dbQuery(
          `SELECT id, created_at, kind, total, expired, upcoming, link_issues, changes,
                  results->'endingSoon' AS ending_soon
           FROM audit_runs ORDER BY id`
        )).rows;
      } else {
        const started = db.prepare(`SELECT 1 FROM activity_log WHERE event = 'system' LIMIT 1`).get();
        if (started) return;
        rows = db.prepare(
          `SELECT id, created_at, kind, total, expired, upcoming, link_issues, changes,
                  json_extract(results, '$.endingSoon') AS ending_soon
           FROM audit_runs ORDER BY id`
        ).all();
      }

      for (const row of rows) {
        let changes = row.changes;
        if (typeof changes === "string") {
          try { changes = JSON.parse(changes); } catch { changes = null; }
        }
        const at = new Date(row.created_at).toISOString();
        await insertActivityRow("audit", {
          kind: row.kind,
          status: "completed",
          runId: Number(row.id),
          durationMs: null,
          total: Number(row.total) || 0,
          expired: Number(row.expired) || 0,
          upcoming: Number(row.upcoming) || 0,
          newCards: Number(changes?.counts?.newEvents) || 0,
          endingSoon: row.ending_soon == null ? null : Number(row.ending_soon),
          linkIssues: Number(row.link_issues) || 0,
          backfilled: true
        }, at);
      }
      await insertActivityRow("system", { action: "log-started", backfilled: rows.length });
    })().catch(error => {
      activityBackfillPromise = null;
      console.error("Activity log backfill failed:", error.message);
    });
  }
  await activityBackfillPromise;
}

async function logActivity(event, data) {
  try {
    await ensureActivityBackfill();
    await insertActivityRow(event, data);
  } catch (error) {
    console.error(`Could not write the activity log (${event}):`, error.message);
  }
}

async function loadActivityRows() {
  await ensureActivityBackfill();
  let rows = [];
  if (pgPool) {
    const res = await dbQuery(`SELECT id, at, event, data FROM activity_log ORDER BY at, id`);
    rows = res.rows.map(row => ({ id: Number(row.id), at: new Date(row.at).toISOString(), event: row.event, data: row.data || {} }));
  } else if (db) {
    rows = db.prepare(`SELECT id, at, event, data FROM activity_log ORDER BY at, id`).all().map(row => {
      let data = {};
      try { data = JSON.parse(row.data || "{}"); } catch {}
      return { id: Number(row.id), at: row.at, event: row.event, data };
    });
  }

  // The one-time copy of old history can pick up the very audit whose own
  // log entry started the copy. Count each audit run only once.
  const liveRunIds = new Set(
    rows
      .filter(row => row.event === "audit" && !row.data?.backfilled && row.data?.runId != null)
      .map(row => String(row.data.runId))
  );
  return rows.filter(row =>
    !(row.event === "audit" && row.data?.backfilled && liveRunIds.has(String(row.data.runId)))
  );
}

/* ---------- Admin password (separate from the team password) ---------- */

const ADMIN_PASSWORD = String(process.env.ADMIN_PASSWORD || "");
const ADMIN_ENABLED = ADMIN_PASSWORD.length > 0;
const ADMIN_COOKIE = "ecm_admin";
const ADMIN_TTL_MS = Math.max(1, Number(process.env.ADMIN_SESSION_HOURS || 12)) * 60 * 60 * 1000;
const ADMIN_KEY = crypto
  .createHash("sha256")
  .update(`ecm-admin|${ADMIN_PASSWORD}|${process.env.SESSION_SECRET || process.env.CRON_SECRET || ""}`)
  .digest();

function signAdmin(expiresAt) {
  return `${expiresAt}.${crypto.createHmac("sha256", ADMIN_KEY).update(String(expiresAt)).digest("base64url")}`;
}

function hasAdminSession(req) {
  if (!ADMIN_ENABLED || !hasValidSession(req)) return false;
  const [expiresRaw, signature] = readCookie(req, ADMIN_COOKIE).split(".");
  const expiresAt = Number(expiresRaw);
  if (!signature || !Number.isFinite(expiresAt) || expiresAt < Date.now()) return false;
  const expected = Buffer.from(signAdmin(expiresAt).split(".")[1]);
  const given = Buffer.from(signature);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

function setAdminCookie(req, res, value, maxAgeMs) {
  const parts = [
    `${ADMIN_COOKIE}=${encodeURIComponent(value)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    `Max-Age=${Math.max(0, Math.floor(maxAgeMs / 1000))}`
  ];
  if (isSecureRequest(req)) parts.push("Secure");
  res.append("Set-Cookie", parts.join("; "));
}

app.get("/api/admin/session", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ enabled: ADMIN_ENABLED, unlocked: hasAdminSession(req) });
});

app.post("/api/admin/login", async (req, res) => {
  res.set("Cache-Control", "no-store");
  if (!ADMIN_ENABLED) {
    return res.status(503).json({ error: "The admin dashboard is turned off. Set ADMIN_PASSWORD to turn it on." });
  }

  const key = `admin:${getClientIp(req)}`;
  const now = Date.now();
  const attempts = await throttleLoad(key);
  if (attempts.count >= LOGIN_MAX_ATTEMPTS) {
    return res.status(429).json({ error: "Too many attempts. Please wait 5 minutes and try again." });
  }

  const given = crypto.createHash("sha256").update(String(req.body?.password || "")).digest();
  const expected = crypto.createHash("sha256").update(ADMIN_PASSWORD).digest();
  if (!crypto.timingSafeEqual(given, expected)) {
    await throttleFail(key, attempts, "admin");
    return res.status(403).json({ error: "Incorrect admin password." });
  }

  if (ADMIN_TOTP_SECRET) {
    if (!String(req.body?.code || "").trim()) {
      return res.status(403).json({ error: "Enter the 6-digit code from your authenticator app.", needsCode: true });
    }
    if (!verifyTotp(ADMIN_TOTP_SECRET, "admin", req.body.code)) {
      await throttleFail(key, attempts, "admin code");
      return res.status(403).json({ error: "Incorrect or expired code. Try the next code.", needsCode: true });
    }
  }

  await throttleClear(key);
  setAdminCookie(req, res, signAdmin(now + ADMIN_TTL_MS), ADMIN_TTL_MS);
  return res.json({ success: true });
});

app.post("/api/admin/logout", (req, res) => {
  res.set("Cache-Control", "no-store");
  setAdminCookie(req, res, "", 0);
  res.json({ success: true });
});

/* ---------- Admin statistics ---------- */

function bucketKey(dt, unit) {
  if (unit === "day") return dt.toISODate();
  if (unit === "week") return dt.startOf("week").toISODate();
  if (unit === "month") return dt.toFormat("yyyy-MM");
  return dt.toFormat("yyyy");
}

function bucketLabel(start, unit) {
  if (unit === "day") return start.toFormat("d LLL");
  if (unit === "week") return `${start.toFormat("d LLL")}`;
  if (unit === "month") return start.toFormat("LLL yyyy");
  return start.toFormat("yyyy");
}

function emptyCounts() {
  return {
    audits: 0, manual: 0, scheduled: 0, completed: 0, failed: 0,
    emailsSent: 0, emailFailures: 0, downloads: 0,
    downloadsByFormat: {}, durationTotalMs: 0, durationCount: 0
  };
}

function addToCounts(counts, row) {
  const d = row.data || {};
  if (row.event === "audit") {
    counts.audits += 1;
    if (d.kind === "scheduled") counts.scheduled += 1; else counts.manual += 1;
    if (d.status === "failed") counts.failed += 1; else counts.completed += 1;
    if (d.emailStatus === "sent" || d.emailStatus === "failure-notice") counts.emailsSent += Number(d.emailsSent) || 0;
    if (d.emailStatus === "failed") counts.emailFailures += 1;
    if (d.status !== "failed" && Number(d.durationMs) > 0) {
      counts.durationTotalMs += Number(d.durationMs);
      counts.durationCount += 1;
    }
  } else if (row.event === "download") {
    counts.downloads += 1;
    const format = d.format || "xlsx-tabs";
    counts.downloadsByFormat[format] = (counts.downloadsByFormat[format] || 0) + 1;
  }
}

function finishCounts(counts) {
  const { durationTotalMs, durationCount, ...rest } = counts;
  return { ...rest, avgDurationSec: durationCount ? Math.round(durationTotalMs / durationCount / 1000) : null };
}

function findingsOf(row) {
  const d = row.data || {};
  return {
    at: row.at,
    runId: d.runId ?? null,
    kind: d.kind,
    total: d.total ?? null,
    expired: d.expired ?? null,
    newCards: d.newCards ?? null,
    endingSoon: d.endingSoon ?? null,
    linkIssues: d.linkIssues ?? null
  };
}

// Scheduled times that were due, and which of them ran.
function computeScheduleRuns(rows, currentSchedule, now) {
  const scheduleRows = rows.filter(r => r.event === "schedule");
  const timeline = [];
  if (!scheduleRows.length && currentSchedule) {
    const firstAt = rows.length ? rows[0].at : now.toISO();
    const savedAt = currentSchedule.savedAt && currentSchedule.savedAt > firstAt ? currentSchedule.savedAt : firstAt;
    timeline.push({ at: savedAt, settings: currentSchedule });
  }
  for (const row of scheduleRows) {
    timeline.push({ at: row.at, settings: row.data.action === "saved" ? row.data : null });
  }

  const scheduledAudits = rows.filter(r => r.event === "audit" && r.data.kind === "scheduled");
  // A time in the last 15 minutes that has not run yet may still be running:
  // it is left out instead of being counted as missed.
  const graceStart = now.minus({ minutes: 15 }).toMillis();
  const occurrences = [];

  timeline.forEach((entry, index) => {
    if (!entry.settings) return;
    const from = DateTime.fromISO(entry.at);
    const until = index + 1 < timeline.length ? DateTime.fromISO(timeline[index + 1].at) : now;
    const end = until < now ? until : now;
    let cursor = from;
    for (let i = 0; i < 2000; i++) {
      const next = getNextOccurrence(entry.settings, cursor);
      if (!next || next > end) break;
      occurrences.push(next.toUTC());
      cursor = next;
    }
  });

  return occurrences.map(occ => {
    const ms = occ.toMillis();
    const match = scheduledAudits.find(r => {
      const forMs = r.data.scheduledFor ? Date.parse(r.data.scheduledFor) : NaN;
      if (Number.isFinite(forMs)) return Math.abs(forMs - ms) < 60 * 1000;
      const atMs = Date.parse(r.at);
      return atMs >= ms - 60 * 1000 && atMs <= ms + 30 * 60 * 1000;
    });
    if (!match && ms > graceStart) return null; // may still be running
    return {
      at: occ.toISO(),
      status: !match ? "missed" : match.data.status === "failed" ? "failed" : "ran"
    };
  }).filter(Boolean);
}

async function buildAdminStats() {
  const rows = await loadActivityRows();
  const now = DateTime.now().setZone(ADMIN_TZ);
  const zoned = row => DateTime.fromISO(row.at).setZone(ADMIN_TZ);

  const periodStarts = {
    today: now.startOf("day"),
    week: now.startOf("week"),
    month: now.startOf("month"),
    year: now.startOf("year"),
    all: null
  };

  const periods = {};
  for (const [name, start] of Object.entries(periodStarts)) {
    const counts = emptyCounts();
    for (const row of rows) {
      if (!start || zoned(row) >= start) addToCounts(counts, row);
    }
    periods[name] = finishCounts(counts);
  }

  const firstAt = rows.length ? zoned(rows[0]) : now;
  const seriesSpec = {
    day: { unit: "day", count: 30 },
    week: { unit: "week", count: 12 },
    month: { unit: "month", count: 12 },
    year: { unit: "year", count: Math.max(1, now.year - firstAt.year + 1) }
  };

  const series = {};
  for (const [name, spec] of Object.entries(seriesSpec)) {
    const unitStart = now.startOf(spec.unit);
    const buckets = [];
    const byKey = new Map();
    for (let i = spec.count - 1; i >= 0; i--) {
      const start = unitStart.minus({ [`${spec.unit}s`]: i });
      const bucket = { key: bucketKey(start, spec.unit), label: bucketLabel(start, spec.unit), start: start.toISO(), counts: emptyCounts(), latest: null };
      buckets.push(bucket);
      byKey.set(bucket.key, bucket);
    }
    for (const row of rows) {
      const bucket = byKey.get(bucketKey(zoned(row), spec.unit));
      if (!bucket) continue;
      addToCounts(bucket.counts, row);
      if (row.event === "audit" && row.data.status !== "failed") bucket.latest = findingsOf(row);
    }
    series[name] = buckets.map(b => ({ key: b.key, label: b.label, start: b.start, ...finishCounts(b.counts), latest: b.latest }));
  }

  let currentSchedule = null;
  try {
    currentSchedule = await loadSavedSchedule();
  } catch {}

  const runs = computeScheduleRuns(rows, currentSchedule, now);
  const scheduleCounts = {};
  for (const [name, start] of Object.entries(periodStarts)) {
    const inPeriod = runs.filter(r => !start || DateTime.fromISO(r.at).setZone(ADMIN_TZ) >= start);
    scheduleCounts[name] = {
      due: inPeriod.length,
      ran: inPeriod.filter(r => r.status === "ran").length,
      failed: inPeriod.filter(r => r.status === "failed").length,
      missed: inPeriod.filter(r => r.status === "missed").length
    };
  }

  const lastAudit = [...rows].reverse().find(r => r.event === "audit" && r.data.status !== "failed");

  return {
    generatedAt: new Date().toISOString(),
    timezone: ADMIN_TZ,
    logStartedAt: rows.length ? rows[0].at : null,
    periods,
    series,
    latest: lastAudit ? findingsOf(lastAudit) : null,
    schedule: {
      current: currentSchedule
        ? {
            summary: formatScheduleCadence(currentSchedule),
            frequency: currentSchedule.frequency,
            time: currentSchedule.time,
            timezone: currentSchedule.timezone,
            format: currentSchedule.format,
            recipients: Array.isArray(currentSchedule.emails) ? currentSchedule.emails.length : parseEmailList(currentSchedule.email).valid.length,
            savedAt: currentSchedule.savedAt || null,
            nextRunAt: getNextRunIso(currentSchedule)
          }
        : null,
      counts: scheduleCounts,
      missed: runs.filter(r => r.status !== "ran").slice(-10).reverse()
    },
    recent: rows.filter(r => r.event !== "system").slice(-50).reverse().map(r => ({ id: r.id, at: r.at, event: r.event, data: r.data }))
  };
}

/* =========================================================
   REMOVE AN ENTRY FROM THE ADMIN ACTIVITY (clean up test entries)
   Admin only, always in two steps: a preview that changes nothing, then the
   removal with confirm:true. Everything removed is first saved as a backup
   (database table monitor_state on Postgres, data/deleted-backups locally).
   Removing an audit also removes its saved report and its download entries,
   renumbers the later audits (#8 becomes #7 ...) and repoints "compared to"
   references, so the history has no hole. All in one transaction: if any
   step fails, nothing changes.
========================================================= */

const DELETE_BACKUPS_KEPT = 15;
const isJsonRunId = value => value != null && /^\d+$/.test(String(value));

function parseMaybeJson(value) {
  if (value && typeof value === "object") return value;
  try { return JSON.parse(value || "null"); } catch { return null; }
}

// One small interface over Postgres (inside a transaction) and SQLite.
async function withActivityTransaction(work) {
  if (pgPool) {
    await initSupabaseSchema();
    const client = await pgPool.connect();
    const toPg = sql => { let n = 0; return sql.replace(/\?/g, () => `$${++n}`); };
    const tx = {
      json: "?::jsonb",
      all: async (sql, params = []) => (await client.query(toPg(sql), params)).rows,
      run: async (sql, params = []) => (await client.query(toPg(sql), params)).rowCount
    };
    try {
      await client.query("BEGIN");
      const result = await work(tx);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }
  const tx = {
    json: "?",
    all: async (sql, params = []) => db.prepare(sql).all(...params),
    run: async (sql, params = []) => db.prepare(sql).run(...params).changes
  };
  db.exec("BEGIN");
  try {
    const result = await work(tx);
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    throw error;
  }
}

async function planActivityRemoval(tx, entryId) {
  const rows = await tx.all(`SELECT id, at, event, data FROM activity_log WHERE id = ? AND event <> 'system'`, [entryId]);
  if (!rows.length) return null;
  const entry = { id: Number(rows[0].id), at: new Date(rows[0].at).toISOString(), event: rows[0].event, data: parseMaybeJson(rows[0].data) || {} };
  const plan = { entry, activityIds: [entry.id], runId: null, auditRow: null, downloads: 0, laterAudits: 0 };

  if (entry.event === "audit" && entry.data.status !== "failed" && isJsonRunId(entry.data.runId)) {
    plan.runId = Number(entry.data.runId);
    const all = await tx.all(`SELECT id, event, data FROM activity_log WHERE event IN ('audit','download')`);
    plan.activityIds = all
      .filter(r => isJsonRunId((parseMaybeJson(r.data) || {}).runId) && Number((parseMaybeJson(r.data) || {}).runId) === plan.runId)
      .map(r => Number(r.id));
    plan.downloads = all.filter(r => r.event === "download" && plan.activityIds.includes(Number(r.id))).length;
    if (!plan.activityIds.includes(entry.id)) plan.activityIds.push(entry.id);
    const run = await tx.all(`SELECT id, kind, total, page_url FROM audit_runs WHERE id = ?`, [plan.runId]);
    if (run.length) {
      plan.auditRow = { id: Number(run[0].id), kind: run[0].kind, total: Number(run[0].total), pageUrl: run[0].page_url };
      plan.laterAudits = Number((await tx.all(`SELECT COUNT(*) AS n FROM audit_runs WHERE id > ?`, [plan.runId]))[0].n);
    }
  }
  return plan;
}

function describeRemovalPlan(plan) {
  const audit = plan.entry.event === "audit";
  return {
    entry: { id: plan.entry.id, at: plan.entry.at, event: plan.entry.event, data: plan.entry.data },
    activityEntries: plan.activityIds.length,
    downloadEntries: plan.downloads,
    savedReportRemoved: Boolean(plan.auditRow),
    auditNumber: plan.runId,
    renumberedAudits: plan.auditRow ? plan.laterAudits : 0,
    note: audit && plan.runId && !plan.auditRow
      ? "This audit is no longer in the audit history (only the newest audits are kept), so only its activity entry is removed and no audit is renumbered."
      : null
  };
}

async function saveRemovalBackup(tx, payload) {
  const stamp = payload.removedAt;
  if (pgPool) {
    const key = `admin_removed_${stamp}`;
    await tx.run(`INSERT INTO monitor_state (state_key, payload, updated_at) VALUES (?, ${tx.json}, NOW())`, [key, JSON.stringify(payload)]);
    await tx.run(
      `DELETE FROM monitor_state WHERE state_key LIKE 'admin_removed_%' AND state_key NOT IN
         (SELECT state_key FROM monitor_state WHERE state_key LIKE 'admin_removed_%' ORDER BY state_key DESC LIMIT ${DELETE_BACKUPS_KEPT})`
    );
    return key;
  }
  const dir = path.join(DATA_DIR, "deleted-backups");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `removed-${stamp.replace(/[:.]/g, "-")}.json`);
  fs.writeFileSync(file, JSON.stringify(payload));
  try {
    const old = fs.readdirSync(dir).filter(f => /^removed-.*\.json$/.test(f)).sort().reverse().slice(DELETE_BACKUPS_KEPT);
    for (const f of old) fs.unlinkSync(path.join(dir, f));
  } catch {}
  return path.relative(BASE_DIR, file);
}

async function removeActivityEntry(entryId, { dryRun }) {
  return withActivityTransaction(async tx => {
    const plan = await planActivityRemoval(tx, entryId);
    if (!plan) return null;
    if (dryRun) return { preview: describeRemovalPlan(plan) };

    const idList = plan.activityIds.map(() => "?").join(",");
    const activityRows = await tx.all(`SELECT id, at, event, data FROM activity_log WHERE id IN (${idList})`, plan.activityIds);
    const backup = { removedAt: new Date().toISOString(), activity: activityRows, auditRun: null, renumbered: plan.auditRow ? plan.laterAudits : 0 };
    if (plan.auditRow) {
      backup.auditRun = (await tx.all(`SELECT * FROM audit_runs WHERE id = ?`, [plan.runId]))[0] || null;
    }
    const backupKey = await saveRemovalBackup(tx, backup);

    await tx.run(`DELETE FROM activity_log WHERE id IN (${idList})`, plan.activityIds);

    if (plan.auditRow) {
      const X = plan.runId;
      const page = plan.auditRow.pageUrl;
      await tx.run(`DELETE FROM audit_runs WHERE id = ?`, [X]);

      // "Compared to #X" no longer exists: point at the audit before it, and
      // shift every later reference down by one.
      const prev = (await tx.all(`SELECT id, scanned_at FROM audit_runs WHERE page_url = ? AND id < ? ORDER BY id DESC LIMIT 1`, [page, X]))[0];
      const withChanges = await tx.all(`SELECT id, changes FROM audit_runs WHERE id > ?`, [X]);
      for (const row of withChanges) {
        const changes = parseMaybeJson(row.changes);
        const ref = changes && changes.comparedTo && changes.comparedTo.runId;
        if (!isJsonRunId(ref)) continue;
        if (Number(ref) === X) {
          changes.comparedTo = prev ? { runId: Number(prev.id), scannedAt: new Date(prev.scanned_at).toISOString() } : null;
        } else if (Number(ref) > X) {
          changes.comparedTo.runId = Number(ref) - 1;
        } else continue;
        await tx.run(`UPDATE audit_runs SET changes = ${tx.json} WHERE id = ?`, [JSON.stringify(changes), row.id]);
      }

      // Renumber (two steps so no two rows ever share an id).
      await tx.run(`UPDATE audit_runs SET id = -(id - 1) WHERE id > ?`, [X]);
      await tx.run(`UPDATE audit_runs SET id = -id WHERE id < 0`);
      if (pgPool) {
        await tx.run(`SELECT setval(pg_get_serial_sequence('audit_runs', 'id'), COALESCE((SELECT MAX(id) FROM audit_runs), 0) + 1, false)`);
      } else {
        await tx.run(`UPDATE sqlite_sequence SET seq = (SELECT COALESCE(MAX(id), 0) FROM audit_runs) WHERE name = 'audit_runs'`);
      }

      // Activity entries of later audits and downloads follow the new numbers.
      const refs = await tx.all(`SELECT id, data FROM activity_log WHERE event IN ('audit','download')`);
      for (const row of refs) {
        const data = parseMaybeJson(row.data);
        if (data && isJsonRunId(data.runId) && Number(data.runId) > X) {
          data.runId = Number(data.runId) - 1;
          await tx.run(`UPDATE activity_log SET data = ${tx.json} WHERE id = ?`, [JSON.stringify(data), row.id]);
        }
      }
    }
    return { removed: describeRemovalPlan(plan), backup: backupKey, plan };
  });
}

// Keeps the saved "latest scheduled results" in step after an audit is removed.
async function adjustLatestScheduledResults(removedRunId) {
  const fix = results => {
    if (!results || !isJsonRunId(results.runId)) return results;
    const id = Number(results.runId);
    if (id === removedRunId) return null;
    if (id > removedRunId) results.runId = id - 1;
    return results;
  };
  try {
    if (pgPool) {
      const saved = await loadMonitorState("latest_scheduled_results");
      if (saved) {
        const next = fix(saved);
        if (next === null) await deleteMonitorState("latest_scheduled_results");
        else await saveMonitorState("latest_scheduled_results", next);
      }
    } else if (latestScheduledResults) {
      latestScheduledResults = fix(latestScheduledResults);
    }
  } catch (error) {
    console.warn("Could not update the saved scheduled results after a removal:", error.message);
  }
}

app.post("/api/admin/activity/remove", async (req, res) => {
  res.set("Cache-Control", "no-store");
  if (!ADMIN_ENABLED) return res.status(503).json({ error: "The admin dashboard is turned off." });
  if (!hasAdminSession(req)) return res.status(403).json({ error: "Admin password required.", adminRequired: true });
  if (!isHistoryAvailable()) return res.status(503).json({ error: "No database is connected." });

  const entryId = Number(req.body?.id);
  if (!Number.isInteger(entryId) || entryId <= 0) return res.status(400).json({ error: "Missing entry." });
  const confirmed = req.body?.confirm === true;

  let claim = null;
  try {
    if (confirmed) {
      // No audit may start or finish while audit numbers are being shifted.
      if (await isScheduledScanRunning() || await isManualScanRunning()) {
        return res.status(409).json({ error: "An audit is running right now. Wait for it to finish, then remove the entry." });
      }
      claim = await claimManualScan();
      if (!claim) return res.status(409).json({ error: "An audit is running right now. Wait for it to finish, then remove the entry." });
    }
    const result = await removeActivityEntry(entryId, { dryRun: !confirmed });
    if (!result) return res.status(404).json({ error: "That entry no longer exists. Refresh the page." });
    if (!confirmed) return res.json(result);

    if (result.plan.auditRow) await adjustLatestScheduledResults(result.plan.runId);
    console.log(`Admin removed activity entry ${entryId}: ${JSON.stringify({ ...result.removed, entry: undefined })}; backup ${result.backup}`);
    return res.json({ success: true, removed: result.removed, backup: result.backup });
  } catch (error) {
    console.error("Removing an activity entry failed:", error.message);
    return res.status(500).json({ error: `Nothing was changed. ${error.message}` });
  } finally {
    if (claim) await releaseManualScan(claim);
  }
});

/* ---------- Undo: restore a removed entry from its backup ---------- */

const BACKUP_ID_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const backupFilePath = id => path.join(DATA_DIR, "deleted-backups", `removed-${id.replace(/[:.]/g, "-")}.json`);

function summarizeBackup(id, b) {
  const entries = (b.activity || []).map(r => ({ event: r.event, at: new Date(r.at).toISOString(), data: parseMaybeJson(r.data) || {} }));
  return {
    id,
    removedAt: b.removedAt || id,
    entries,
    auditNumber: b.auditRun ? Number(b.auditRun.id) : null,
    hasReport: Boolean(b.auditRun)
  };
}

async function listRemovalBackups() {
  const out = [];
  if (pgPool) {
    await initSupabaseSchema();
    const res = await dbQuery(
      `SELECT state_key, payload->'removedAt' AS removed_at, payload->'activity' AS activity,
              payload->'auditRun'->'id' AS audit_id
       FROM monitor_state WHERE state_key LIKE 'admin_removed_%' ORDER BY state_key DESC LIMIT ${DELETE_BACKUPS_KEPT}`
    );
    for (const row of res.rows) {
      const id = row.state_key.replace("admin_removed_", "");
      if (!BACKUP_ID_PATTERN.test(id)) continue;
      out.push(summarizeBackup(id, {
        removedAt: row.removed_at,
        activity: row.activity,
        auditRun: row.audit_id == null ? null : { id: row.audit_id }
      }));
    }
  } else {
    const dir = path.join(DATA_DIR, "deleted-backups");
    if (fs.existsSync(dir)) {
      const files = fs.readdirSync(dir).filter(f => /^removed-.*\.json$/.test(f)).sort().reverse().slice(0, DELETE_BACKUPS_KEPT);
      for (const file of files) {
        try {
          const b = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
          // The id is the file's own time stamp (older backups differ from removedAt by a few ms).
          const m = file.match(/^removed-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z\.json$/);
          if (!m) continue;
          const id = `${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`;
          out.push(summarizeBackup(id, { ...b, removedAt: b.removedAt || id }));
        } catch {}
      }
    }
  }
  return out;
}

async function readRemovalBackup(tx, id) {
  if (!BACKUP_ID_PATTERN.test(String(id))) return null;
  if (pgPool) {
    const rows = await tx.all(`SELECT payload FROM monitor_state WHERE state_key = ?`, [`admin_removed_${id}`]);
    return rows.length ? parseMaybeJson(rows[0].payload) : null;
  }
  const file = backupFilePath(id);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
}

// Where the audit goes back: audit numbers follow time, so it takes the place
// right after the newest audit that is older than it.
async function planRestore(tx, b) {
  const plan = { activity: b.activity || [], run: b.auditRun || null, newId: null, later: 0 };
  if (!plan.run) return plan;
  const createdIso = new Date(plan.run.created_at).toISOString();
  const prev = (await tx.all(`SELECT MAX(id) AS m FROM audit_runs WHERE created_at <= ?`, [createdIso]))[0];
  const next = (await tx.all(`SELECT MIN(id) AS m FROM audit_runs WHERE created_at > ?`, [createdIso]))[0];
  const originalId = Number(plan.run.id);
  const prevMax = prev && prev.m != null ? Number(prev.m) : null;
  const nextMin = next && next.m != null ? Number(next.m) : null;
  // Back to its old number when that still fits between its neighbours,
  // otherwise right after the newest audit that is older than it.
  if ((prevMax == null || originalId > prevMax) && (nextMin == null || originalId <= nextMin)) plan.newId = originalId;
  else if (prevMax != null) plan.newId = prevMax + 1;
  else plan.newId = Math.min(originalId, nextMin);
  plan.later = Number((await tx.all(`SELECT COUNT(*) AS n FROM audit_runs WHERE id >= ?`, [plan.newId]))[0].n);
  return plan;
}

function describeRestore(plan, id) {
  return {
    id,
    entries: plan.activity.length,
    auditNumber: plan.run ? plan.newId : null,
    originalNumber: plan.run ? Number(plan.run.id) : null,
    laterAuditsShift: plan.later
  };
}

async function restoreRemoval(id, { dryRun }) {
  let backupFile = null;
  const result = await withActivityTransaction(async tx => {
    const b = await readRemovalBackup(tx, id);
    if (!b) return null;
    const plan = await planRestore(tx, b);
    if (dryRun) return { preview: describeRestore(plan, id) };

    const runId = plan.newId;
    if (plan.run) {
      const run = plan.run;
      const page = run.page_url;
      // Make room: later audits and everything pointing at them move up by one.
      const refs = await tx.all(`SELECT id, changes FROM audit_runs`);
      for (const row of refs) {
        const changes = parseMaybeJson(row.changes);
        const ref = changes && changes.comparedTo && changes.comparedTo.runId;
        if (isJsonRunId(ref) && Number(ref) >= runId) {
          changes.comparedTo.runId = Number(ref) + 1;
          await tx.run(`UPDATE audit_runs SET changes = ${tx.json} WHERE id = ?`, [JSON.stringify(changes), row.id]);
        }
      }
      await tx.run(`UPDATE audit_runs SET id = -(id + 1) WHERE id >= ?`, [runId]);
      await tx.run(`UPDATE audit_runs SET id = -id WHERE id < 0`);

      const asText = v => (v == null ? null : typeof v === "string" ? v : JSON.stringify(v));
      // The saved "compared to" number may be out of date if other audits were
      // restored or removed meanwhile: find that audit again by its scan time.
      const ownChanges = parseMaybeJson(run.changes);
      if (ownChanges && ownChanges.comparedTo && ownChanges.comparedTo.scannedAt) {
        const target = await tx.all(`SELECT id FROM audit_runs WHERE page_url = ? AND scanned_at = ? ORDER BY id LIMIT 1`,
          [page, new Date(ownChanges.comparedTo.scannedAt).toISOString()]);
        if (target.length) {
          ownChanges.comparedTo.runId = Number(target[0].id);
          run.changes = ownChanges;
        }
      }
      await tx.run(
        `INSERT INTO audit_runs (id, created_at, scanned_at, kind, page_url, total, expired, upcoming, link_issues, changes, results)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ${tx.json}, ${tx.json})`,
        [runId, new Date(run.created_at).toISOString(), run.scanned_at ? new Date(run.scanned_at).toISOString() : null,
         run.kind, page, run.total, run.expired, run.upcoming, run.link_issues, asText(run.changes), asText(run.results)]
      );

      // The next audit of the same page compared itself to the one before this
      // audit; it compares to this audit again.
      const predecessor = (await tx.all(`SELECT id FROM audit_runs WHERE page_url = ? AND id < ? ORDER BY id DESC LIMIT 1`, [page, runId]))[0];
      const successor = (await tx.all(`SELECT id, changes FROM audit_runs WHERE page_url = ? AND id > ? ORDER BY id LIMIT 1`, [page, runId]))[0];
      if (successor) {
        const changes = parseMaybeJson(successor.changes);
        const ref = changes && changes.comparedTo && changes.comparedTo.runId;
        const pointedAtPredecessor = predecessor && isJsonRunId(ref) && Number(ref) === Number(predecessor.id);
        if (changes && (pointedAtPredecessor || (!predecessor && !isJsonRunId(ref)))) {
          changes.comparedTo = { runId: runId, scannedAt: run.scanned_at ? new Date(run.scanned_at).toISOString() : null };
          await tx.run(`UPDATE audit_runs SET changes = ${tx.json} WHERE id = ?`, [JSON.stringify(changes), successor.id]);
        }
      }
      if (pgPool) {
        await tx.run(`SELECT setval(pg_get_serial_sequence('audit_runs', 'id'), COALESCE((SELECT MAX(id) FROM audit_runs), 0) + 1, false)`);
      } else {
        await tx.run(`UPDATE sqlite_sequence SET seq = (SELECT COALESCE(MAX(id), 0) FROM audit_runs) WHERE name = 'audit_runs'`);
      }

      const rows = await tx.all(`SELECT id, data FROM activity_log WHERE event IN ('audit','download')`);
      for (const row of rows) {
        const data = parseMaybeJson(row.data);
        if (data && isJsonRunId(data.runId) && Number(data.runId) >= runId) {
          data.runId = Number(data.runId) + 1;
          await tx.run(`UPDATE activity_log SET data = ${tx.json} WHERE id = ?`, [JSON.stringify(data), row.id]);
        }
      }
    }

    for (const row of plan.activity) {
      const data = parseMaybeJson(row.data) || {};
      if (plan.run && isJsonRunId(data.runId) && Number(data.runId) === Number(plan.run.id)) data.runId = runId;
      await tx.run(`INSERT INTO activity_log (id, at, event, data) VALUES (?, ?, ?, ${tx.json})`,
        [row.id, new Date(row.at).toISOString(), row.event, JSON.stringify(data)]);
    }
    if (pgPool) {
      await tx.run(`SELECT setval(pg_get_serial_sequence('activity_log', 'id'), COALESCE((SELECT MAX(id) FROM activity_log), 0) + 1, false)`);
      await tx.run(`DELETE FROM monitor_state WHERE state_key = ?`, [`admin_removed_${id}`]);
    } else {
      await tx.run(`UPDATE sqlite_sequence SET seq = (SELECT COALESCE(MAX(id), 0) FROM activity_log) WHERE name = 'activity_log'`);
      backupFile = backupFilePath(id);
    }
    return { restored: describeRestore(plan, id), plan };
  });
  if (result && backupFile) { try { fs.unlinkSync(backupFile); } catch {} }
  return result;
}

async function shiftLatestScheduledResults(fromId, delta) {
  const fix = results => {
    if (!results || !isJsonRunId(results.runId)) return results;
    if (Number(results.runId) >= fromId) results.runId = Number(results.runId) + delta;
    return results;
  };
  try {
    if (pgPool) {
      const saved = await loadMonitorState("latest_scheduled_results");
      if (saved) await saveMonitorState("latest_scheduled_results", fix(saved));
    } else if (latestScheduledResults) {
      latestScheduledResults = fix(latestScheduledResults);
    }
  } catch (error) {
    console.warn("Could not update the saved scheduled results after a restore:", error.message);
  }
}

// Runs work while no audit is running and none can start; null if one is running.
async function whileAuditsQuiet(work) {
  if (await isScheduledScanRunning() || await isManualScanRunning()) return null;
  const claim = await claimManualScan();
  if (!claim) return null;
  try { return { value: await work() }; } finally { await releaseManualScan(claim); }
}

function adminGate(req, res) {
  res.set("Cache-Control", "no-store");
  if (!ADMIN_ENABLED) { res.status(503).json({ error: "The admin dashboard is turned off." }); return false; }
  if (!hasAdminSession(req)) { res.status(403).json({ error: "Admin password required.", adminRequired: true }); return false; }
  if (!isHistoryAvailable()) { res.status(503).json({ error: "No database is connected." }); return false; }
  return true;
}

app.get("/api/admin/activity/removed", async (req, res) => {
  if (!adminGate(req, res)) return;
  try {
    return res.json({ removed: await listRemovalBackups() });
  } catch (error) {
    console.error("Listing removed entries failed:", error.message);
    return res.status(500).json({ error: `The removed entries could not be loaded: ${error.message}` });
  }
});

// Delete one backup for good ("Delete forever"). Only the backup
// copies go; the audit history and the statistics are not touched.
app.post("/api/admin/activity/discard", async (req, res) => {
  if (!adminGate(req, res)) return;
  const id = String(req.body?.id || "");
  if (!BACKUP_ID_PATTERN.test(id)) return res.status(400).json({ error: "Missing entry." });
  const confirmed = req.body?.confirm === true;
  try {
    const listed = await listRemovalBackups();
    const targets = listed.filter(b => b.id === id);
    if (!targets.length) return res.status(404).json({ error: "That backup no longer exists. Refresh the page." });
    if (!confirmed) return res.json({ preview: { count: targets.length } });

    let deleted = 0;
    if (pgPool) {
      await initSupabaseSchema();
      for (const b of targets) {
        deleted += (await dbQuery(`DELETE FROM monitor_state WHERE state_key = $1`, [`admin_removed_${b.id}`])).rowCount;
      }
    } else {
      for (const b of targets) {
        try { fs.unlinkSync(backupFilePath(b.id)); deleted += 1; } catch {}
      }
    }
    console.log(`Admin deleted ${deleted} removal backup(s) for good.`);
    return res.json({ success: true, deleted });
  } catch (error) {
    console.error("Deleting removal backups failed:", error.message);
    return res.status(500).json({ error: `Nothing was deleted. ${error.message}` });
  }
});

app.post("/api/admin/activity/restore", async (req, res) => {
  if (!adminGate(req, res)) return;
  const id = String(req.body?.id || "");
  if (!BACKUP_ID_PATTERN.test(id)) return res.status(400).json({ error: "Missing entry." });
  const confirmed = req.body?.confirm === true;
  const busy = { error: "An audit is running right now. Wait for it to finish, then restore the entry." };
  try {
    let result;
    if (!confirmed) {
      result = await restoreRemoval(id, { dryRun: true });
    } else {
      const guarded = await whileAuditsQuiet(() => restoreRemoval(id, { dryRun: false }));
      if (!guarded) return res.status(409).json(busy);
      result = guarded.value;
    }
    if (!result) return res.status(404).json({ error: "That backup no longer exists. Refresh the page." });
    if (!confirmed) return res.json(result);
    if (result.plan.run) await shiftLatestScheduledResults(result.plan.newId, 1);
    console.log(`Admin restored removed entry ${id}: ${JSON.stringify(result.restored)}`);
    return res.json({ success: true, restored: result.restored });
  } catch (error) {
    console.error("Restoring an entry failed:", error.message);
    return res.status(500).json({ error: `Nothing was changed. ${error.message}` });
  }
});

app.get("/api/admin/stats", async (req, res) => {
  res.set("Cache-Control", "no-store");
  if (!ADMIN_ENABLED) {
    return res.status(503).json({ error: "The admin dashboard is turned off. Set ADMIN_PASSWORD to turn it on." });
  }
  if (!hasAdminSession(req)) {
    return res.status(403).json({ error: "Admin password required.", adminRequired: true });
  }
  if (!isHistoryAvailable()) {
    return res.status(503).json({ error: "No database is connected, so there is no activity to show." });
  }
  try {
    return res.json(await buildAdminStats());
  } catch (error) {
    console.error("Admin stats failed:", error.message);
    return res.status(500).json({ error: `The admin statistics could not be loaded: ${error.message}` });
  }
});

// The admin page itself (needs the normal sign-in; the data needs the admin password).
app.get(["/admin", "/admin.html"], (req, res) => {
  res.set("Cache-Control", "no-store");
  if (!hasValidSession(req)) {
    return res.redirect(302, `/login?next=${encodeURIComponent("/admin")}`);
  }
  return res.sendFile(path.join(__dirname, "views", "admin.html"));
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