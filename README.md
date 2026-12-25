# Events Content Monitor

[![Open the app](https://img.shields.io/badge/Open_the_app-ecm--audit--tool.vercel.app-00573D?style=for-the-badge)](https://ecm-audit-tool.vercel.app/)
[![Health check](https://img.shields.io/badge/Health-%2Fapi%2Fhealth-C2872B?style=for-the-badge)](https://ecm-audit-tool.vercel.app/api/health)
![Node 24](https://img.shields.io/badge/Node-24-084726?style=flat-square)
![Vercel](https://img.shields.io/badge/Hosted_on-Vercel-063B2B?style=flat-square)
![Supabase](https://img.shields.io/badge/Database-Supabase_Postgres-6C7E44?style=flat-square)

A web tool that audits the event listings on an Events page (built for
[standardprocess.com/events](https://www.standardprocess.com/events)). It finds
**expired** and **upcoming** events, checks registration links, exports Excel/CSV
reports, and runs **scheduled audits that email the report automatically**.

The tool is **read-only**: it never modifies, removes or updates anything on the
website.

| | Address |
|---|---|
| **Production** | https://ecm-audit-tool.vercel.app/ |
| **Health check** | https://ecm-audit-tool.vercel.app/api/health |

> **Note:** The old address `events-content-monitor.vercel.app` is retired (Chrome
> flagged it). Always share and bookmark **ecm-audit-tool.vercel.app**.

---

## Contents

1. [Features](#features)
2. [How it works](#how-it-works)
3. [Tech stack](#tech-stack)
4. [Project structure](#project-structure)
5. [Run locally](#run-locally)
6. [Environment variables](#environment-variables)
7. [Deploy to Vercel](#deploy-to-vercel)
8. [Scheduler setup (Supabase pg_cron)](#scheduler-setup-supabase-pg_cron)
9. [API reference](#api-reference)
10. [Troubleshooting](#troubleshooting)
11. [Known limitations](#known-limitations)

---

## Features

### Manual audit
- Enter the Events page URL and click **Run Event Audit** (about 45–60 seconds).
  While it runs, a progress line shows **Opening page → Reading cards → Checking
  links → Comparing**: a tick marks each finished step and the current one is
  in bold. The server does not report its progress during a scan, so the steps
  move on after typical times (about 8, 22 and 45 seconds); **Comparing** stays
  on until the audit finishes.
- Reads every event card: title, date/time, credits, venue, description,
  registration link, image and its location on the page
  (e.g. `EVENTS BY LOCATION / California`, `WEBINAR`). The few cards at the top of
  the page (under the "Upcoming Events" title), outside any tab or accordion,
  get the location **Featured Events**, so no card has a blank location and the
  name doesn't clash with the Upcoming status. In the split Excel they have their
  own **Featured Events** tab.
- Marks each event **Expired** or **Upcoming** and lists findings: unreadable
  dates, broken or blocked registration links, missing links.
- Flags events **ending soon**: an upcoming event whose end time is **within
  7 days of the audit** gets a plum **"Ends in N days"** badge (or "Ends within
  a day"). It still counts as **Upcoming**; it is an early warning so the team can
  plan replacements before the card expires. It is worked out from the audit
  time, so an old report reads the same when it is reopened. The count is per
  event card, like the totals (an event listed under several states counts once
  per card).
- Takes a **screenshot of each expired card** as evidence (kept for 30 days).
- Results dashboard with totals (events, expired, upcoming, **new cards found**),
  quick filters (**All / Expired / Upcoming / New cards / Ending soon**), search and an event
  details window. Click **New Cards Found** (or the **New cards** filter) to see
  only the new cards and **where they are on the page**. New cards are shown in
  amber and get a gold **New card** badge. Broken registration links show as an alert above the list
  (only when there are any), with the reason for each. Under **Upcoming Events**,
  a plum line shows how many end within 7 days (click it to list them), or
  "None ending in the next 7 days".
- **Audited Events are grouped by page section**, in the same order as the
  website (Featured Events, Webinar, Seminar, Continuing Education, Conference,
  Veterinary, Events By Location). Sections start **folded**, so the page stays
  short, and opening one section closes the one that was open. Events By
  Location opens into one folded group per state. Each section
  header shows its number of events and a **new**, **ending soon**, **expired** or
  **broken link** marker when it has one. **Expand all / Collapse all** buttons are above the
  list. With a filter or search active, only the matching sections are shown,
  already open. A **Back to top** button appears while scrolling the results.
- **Smooth movement:** sections slide open and closed (about 0.3 s). When opening
  one section closes another above it, the section you clicked stays where you
  clicked it instead of the page jumping. In Recent Audits, **View more** and
  **Show less** grow and shrink the list smoothly, with the older audits fading
  in. The **filter buttons** have a coloured highlight that glides to the
  selected one (green, red for Expired, amber for New cards, plum for Ending
  soon). The **totals count up** from 0 (about 0.9 s) once they are on screen,
  so the count is seen even after the page scrolls to the results. **New cards
  glow amber** (two soft pulses) the first time they are seen after an audit is
  shown or opened; changing a filter does not replay it. Devices set to "reduce
  motion" skip all of these animations.
- **Loading placeholders:** while the page loads, grey shimmering shapes fill the
  **Latest audit** card and **Recent Audits** until the data arrives (the
  Latest audit card disappears again if there are no audits yet). Opening an
  older audit shows placeholder cards in the results until it loads; if it
  cannot be loaded, the audit that was showing comes back and a red pop-up
  explains why.
- **Pop-up messages** confirm actions: "Audit complete: 464 events checked",
  "Report downloaded: …", "Showing audit #12 (…)", "Schedule saved: …" and
  "Schedule disabled". They appear just under the header (top-right on desktop
  and tablet, full width on phones), stay for 5 seconds (paused while the mouse
  is over them) and can be closed with ×. Errors (for example an export or an
  old audit that could not be loaded) show in red and stay until closed. The
  usual messages in the audit and schedule panels are still shown.
- Export to **Excel (Summary + split tabs by page section)**, **Excel (single
  sheet)** or **CSV**. The file is built on the server, so the download is the
  same as the file attached to the scheduled email. The **Export Report** button
  shows a spinner with "Preparing…" while the file is built, then
  "✓ Downloaded" for about 2 seconds. Excel uses the brand colours:
  - **Summary** tab: audit details, six result tiles (Events, Expired,
    Upcoming, Ending soon, New cards, Broken links), then **New Cards Found**
    (title, date, **page location**, venue, link), **Events Ending Soon** (title,
    date, days left, page location, link), **Expired Events** (with screenshot
    link), **Broken Registration Links** (with the reason) and **Events by Page
    Section** (events, expired, new cards, broken links and ending soon per tab).
  - Event tabs (All Events + one per page section) and the CSV have 12 columns:
    Status, **New Card**, Event Title, Date & Time, **Page Location**, Venue,
    CE Credits, Registration Link (Working / Broken + reason / Not checked + why),
    Registration URL, Description, Audit Note, Expired Card Screenshot.
    For events ending soon the Audit Note reads "Ending soon: ends in N days".
  - Each event tab has a totals line (with "N upcoming (N ending soon)") and a
    colour key: expired rows red, new cards amber, ending soon plum (Status and
    Audit Note cells), links the website did not let us check grey. Links are
    clickable, the header row is frozen with filter arrows, and tabs print
    landscape.
- **Print summary** (button next to Export Report, or `P` / Ctrl+P while an audit
  is shown) opens the browser's print window, where it can be printed or saved
  with **Save as PDF** (suggested name like "Event audit #2 2027-01-15 summary").
  It shows the audit shown on screen: audit number and type, date, page, the six
  totals, an "All clear" or "needs attention" line, events per page section,
  and lists of **new cards**, **expired events**, **events ending soon** and
  **broken links** (each only when there are any). The same event listed in
  several places (for example one card per state) is shown once with where it
  is listed ("Events By Location: 52 states"); counts stay per card, like the
  email and Excel. It always prints in light colours, even in dark mode. An
  all-clear audit fits on one A4 page; long lists continue on the next page.
  For every card and every detail, use the Excel export.

### Scheduled audits
- **Daily, weekly or monthly** at a chosen time and timezone, to one or more
  recipients, in the chosen report format.
- Starts **within about a minute** of the scheduled time; the report is emailed
  when the audit finishes (about 1 minute later).
- Live status in the app:
  - **Next audit: …** shows exactly when the next run starts.
  - **Scheduled Audit In Progress…** while it runs.
  - **Audit Done · Report Sent** or **Scheduled Audit Failed** (with the reason).
  - A warning if the scheduler trigger has stopped calling the app.
- **Run Event Audit is locked** while a scheduled audit is running (the page
  checks every 3 seconds, every 1.5 seconds while one runs).
  - If you click just as a scheduled audit starts, your click is **queued**: the
    page says so, and your audit starts by itself when the scheduled one finishes.
  - If a manual audit is already running when the schedule is due, new manual
    audits are refused at once and the scheduled audit **waits** for the running
    one (up to about 75 seconds), then runs. Its results, report and email are
    the same as always.
  - Only **one manual audit runs at a time**: a second one (another tab, a
    refresh mid-audit) is refused with "An audit is already running".
  - On Vercel, a scheduled run whose status was never closed (for example killed
    by the 5-minute limit) is treated as failed after 6 minutes, which unlocks
    manual audits again.
- Each scheduled time runs **only once**, even if the trigger fires more than
  once, and even if a local server connected to the live database
  (`USE_LIVE_DB=true`) is running at the same time: whichever starts first
  claims the time and the other skips it, so recipients never get the report twice.
- **Save the real schedule on the live site only.** A local server keeps its own
  test schedule (see [Run locally](#run-locally)).
- If the audit **cannot read the Events page** (no event cards even after a
  retry), the recipients get a short **"Scheduled Audit Not Completed"** email
  with the reason and the next audit time, instead of a report with empty (0)
  numbers. Nothing is attached and nothing is saved.
- **Sending the report email is retried.** If the mail server fails or drops the
  connection, the send is tried up to 3 times (waiting 3 s, then 8 s). Every try
  carries the same message ID, so the inbox shows **one** copy even when an earlier
  try was actually delivered. A reply that clearly refuses the mail (for example a
  wrong password or a refused address) is not retried. Mail connections time out
  after 20 s (connect) and 60 s (idle), so a stuck mail server cannot hold the
  audit for long.
- If the report **cannot be emailed** to anyone, the audit itself is still saved
  and the status card says **"Audit Done · Report Email Not Sent"** with the mail
  server's own reason (for example "Username and Password not accepted").
  If only some recipients fail, the others still get the report and the admin
  Recent activity shows an "N not delivered" chip.
- Refreshing the page resets the schedule form to its defaults and clears the
  recipients; the active schedule stays visible in the status line.

### Audit history and new cards
- Every manual and scheduled audit is saved (latest 10, in Supabase; SQLite locally). Recent Audits shows the 2 newest; **View more** shows the rest. Only the latest 10 are kept: once an older audit is pushed out it cannot be restored (the admin **Recently removed** list only restores audits you removed yourself), so avoid running many test audits on the live site.
- **Recent Audits** lists them with totals and the number of **new cards**;
  **View** opens any past report in the dashboard. The **Latest audit** card
  shows the most recent one at a glance, including the new cards and where they
  are on the page, and an **N ending soon** chip when events end within 7 days
  (audits saved before this feature have no chip).
- **How new cards are found:** behind the scenes each audit is matched against
  the previous audit of the same page (by title, date, venue and page location),
  and any card that was not there before is marked **New card**. Only new cards
  are shown. No other comparison (removed cards, newly expired, links that broke
  or were fixed) is shown in the app, email or reports.
- If far fewer cards than usual are found, the audit shows a short **"Check the
  page"** warning, because that usually means the page layout changed or did not
  load fully.
- An audit that finds **0 cards is never saved** as a result (a manual audit
  shows an error instead). New-card matching also skips any older 0-card audit,
  so one failed page load can never make the next audit report every card as new.

### Report email
- Summary in the email body: totals (Total, Expired, Upcoming, **New cards**;
  the Upcoming tile also shows "N ending soon" when there are any), broken
  registration links, **New Cards Found** with each card's page location,
  **Events Ending Soon** (with "Ends in N days" and page location), broken links (with reasons), expired listings, the actions needed,
  and an **Open Full Report in the App** button that opens that exact audit.
- The subject shows the result and, when there are any, the number of new
  cards and events ending soon, e.g.
  `Event Audit Summary: All Clear (464 Scanned) · 3 New Cards · 5 Ending Soon · Jan 15, 2027`.
  "To Review" then includes "Plan replacements for the N event(s) ending in the
  next 7 days".
- The Excel/CSV report is attached (same file as **Export Report** in the app).
- The subject, the email stats, the attachment's Summary tab and the dashboard
  all come from the same saved audit, so their numbers always match.

### Dark mode
- The 🌙 / ☀️ button in the header (or the `D` key) switches between light and
  dark. On the **first visit the dashboard follows the device setting** (a
  laptop or phone set to dark opens it dark). After a click, the choice is
  remembered in that browser and is used from then on, whatever the device
  setting.
- Covers the whole dashboard, the event details window, pop-ups, placeholders
  and the sign-in page. The status colours stay the same family (green
  upcoming, red expired, amber new cards, plum ending soon), a little brighter
  so they read well on dark. The header keeps its green look (and the festive
  theme while it runs).
- Light mode is unchanged. Printouts are always light.

### Keyboard shortcuts
| Key | Action |
|---|---|
| `/` | Jump to the results search |
| `E` | Export the report (in the selected format) |
| `P` | Print summary / save as PDF |
| `D` | Switch dark / light mode |
| `1` – `5` | Filter: All, Expired, Upcoming, New cards, Ending soon |
| `Esc` | Clear the search, or close a window |
| `?` | Show the list of shortcuts |

Shortcuts are ignored while typing in a field (URL, recipients, search) and when
Ctrl, Alt or Cmd is held. Search, export, print and the filters need an audit on
screen; otherwise a pop-up says "Open or run an audit first". There is no
shortcut that starts an audit.

### Admin dashboard
- Open it with the **Admin** link in the header (`/admin`). It needs the normal
  sign-in **and** a separate admin password (`ADMIN_PASSWORD`). The admin unlock
  lasts 12 hours; **Lock admin** ends it straight away. Without
  `ADMIN_PASSWORD` the page says the admin dashboard is turned off.
- **Activity** for Today, This week, This month, This year or All time:
  audits done (manual / scheduled), failed audits, emails sent, report
  downloads (by format), average audit time and scheduled runs
  ("ran of due", with missed and failed).
- **At a glance**: a hero with the latest audit and the next scheduled run, an
  **alerts strip** (red: last audit failed, 20% or more drop in events, email
  failed; amber: expired events, broken links, missed runs, no audit for 7+
  days; blue: no schedule; green: all healthy) and **trend arrows** on the tiles
  comparing the current period with the previous one.
- **Audits over time** by days, weeks, months or years (manual and scheduled
  stacked), and a **Report downloads** chart. Hover a bar for details, or use
  **Show as table**.
- **Scheduled audits**: the current schedule, how many runs were due, ran,
  failed or were missed, and the dates of missed or failed runs. A run counts
  as missed when its time passed (more than 15 minutes ago) with no audit.
- **Website status over time**: events, expired, new cards, ending soon and
  broken links from the last audit in each period, plus **trend charts** of the
  last 20 audits.
- **Recent activity**: a timeline of the latest 50 audits, downloads and schedule
  changes. Scrolling carries on to the page at the top and bottom of the list.
- **Remove an entry** (trash icon on each entry, for cleaning up test entries):
  a dialog first shows what will go, and nothing changes until you press
  **Remove**. Removing an audit also deletes its saved report and its download
  entries, moves the later audits down one number (#8 becomes #7), and repoints
  "compared to" references; links in emails already sent keep the old number. An
  old audit that is no longer in the history only loses its activity entry. It is
  refused while an audit is running, runs as one transaction (all or nothing),
  and saves a backup first (`data/deleted-backups/` locally, the database table
  `monitor_state` on Vercel; the last 15 are kept).
- **Undo**: removed entries appear under **Recently removed** below the activity
  list (the last 15). **Restore** puts the entry back, and an audit returns with
  its saved report and its old number (newer audits move up by one, "compared to"
  references are repointed). It shows a preview first, is refused while an audit
  is running, and each backup can be restored once.
  **Delete forever** (trash icon on an entry) removes one backup for good, after a
  confirmation. Only the backup copy is deleted; the audit history and the statistics are not changed, but
  the entry can no longer be restored.
- Counts come from a separate **activity log** that is never trimmed, so the
  totals keep growing even though Recent Audits keeps only the last 10. When
  the log starts, it copies in the audits already in history. Downloads and
  schedule changes count from then on; print summaries are not counted.
- Times are India time (IST, `SCHEDULE_TIMEZONE`); weeks start on Monday.
  Works in light and dark mode, on phones, and has a **Print** button.

### Sign-in and recipients
- With `APP_PASSWORD` set, the app asks for the team password. Sessions last
  7 days; **Sign out** is in the header. After 10 wrong attempts from one address,
  sign-in is blocked for 5 minutes.
- With `ALLOWED_EMAIL_DOMAINS` set, reports can only be sent to those domains.

### Festive theme (this season only)
- From **15 to 30 December 2026** the dashboard header and the sign-in page's left
  panel show a **Christmas** look (pine green, gold line, light snow,
  "Season's Greetings"). From **31 December to 6 January 2027** they show a
  **New Year** look (midnight navy, gold sparkles, "Happy New Year 2027").
- It switches by each visitor's own date, with nothing to deploy. From
  **7 January 2027** the normal look is back for good (`FESTIVE_LAST_DAY` in
  `public/festive.js`; move it forward to use the theme again).
- Only the look changes: audits, status colours, emails and Excel files are not
  affected. The **×** on the greeting chip turns it off (remembered per season),
  devices set to "reduce motion" get no snow or sparkles, and
  `?festive=christmas` / `?festive=newyear` / `?festive=off` previews a look.

### Date handling
- Understands the formats used on the site, including time ranges with time zones
  (`12:00 PM - 1:00 PM CT`) and multi-day ranges
  (`Saturday, February 20, 2027 8:30 AM - 5:30PM to Sunday, February 21, 2027 …`,
  which uses the end of the **last** day).
- An event is expired only after its real end time in its own time zone
  (default `America/Chicago`). Dates that cannot be parsed confidently are flagged
  instead of guessed.

---


### Security protections

- **Browser protections:** every page and API reply carries headers that block framing, content sniffing and referrer leaks, force HTTPS, and limit scripts, styles and images to the tool's own (set in `server.js` and `vercel.json`).
- **Cross-site request check:** a browser request that changes something is refused (403) if it comes from another website. The scheduler and scripts send no origin and are unaffected.
- **Login attempt limit:** 10 wrong passwords or codes in 5 minutes locks that address out for the rest of the window, for both the team and admin logins. On Vercel the count is saved in the database, so a new server instance does not reset it. Wrong attempts are written to the server log.
- **Two-step sign-in (optional):** set `APP_TOTP_SECRET` and/or `ADMIN_TOTP_SECRET`. Run `node scripts/totp-secret.js`, add the key to the settings (`.env` and Vercel), then add it to an authenticator app ("Enter a setup key"). A code works once and a code from the neighbouring 30-second step is accepted for clock drift. Keep the key private.

## How it works

```
User browser ──► Vercel (Express API + static frontend)
                   ├─ Playwright + headless Chromium ──► Events page
                   ├─ Supabase Postgres (schedule, run status, screenshots)
                   └─ Nodemailer ──► SMTP ──► report email

Supabase pg_cron (every minute) ──pg_net──► /api/cron/scheduled-scan
```

1. **Open the page in a real browser.** The Events site runs a JavaScript bot
   challenge and then reloads itself, so a plain HTTP fetch only receives the
   challenge page. The tool uses headless Chromium and waits until the event cards
   are present and stable (no reload in progress). If no cards appear, it loads
   the page **once more in a fresh tab**. If there are still none, the audit stops
   with a clear error (and logs the page title, reloads and cards seen) rather
   than reporting 0 events.
2. **Extract** all `.event-card` elements and their tab / section labels. A card
   outside any tab or accordion gets the location `Featured Events`. Older audits
   saved those cards with a blank location or `Upcoming Events`; all three names
   are treated as the same place, both when finding new cards and when showing or
   exporting old audits, so the same cards are never reported as new.
3. **Classify** each event by its end time.
4. **Check registration links**, once per unique URL (the page reuses about 30
   links across about 519 cards), with a GET retry when a site rejects HEAD
   requests or rate-limits.
5. **Screenshot** expired cards and store them (SQLite locally, Supabase on Vercel).
6. **Report:** show results on screen, or email an Excel/CSV attachment for
   scheduled runs.

**Scheduled runs on Vercel.** Serverless functions only run while answering a
request, so an in-process timer cannot work there. A Supabase `pg_cron` job calls
`/api/cron/scheduled-scan` every minute. The endpoint:

1. checks the `CRON_SECRET` bearer token,
2. loads the saved schedule from Supabase and works out whether a run is due,
3. atomically claims that scheduled time in Postgres (no duplicate runs),
4. answers immediately (`202`) and runs the audit in the background using
   `waitUntil` from `@vercel/functions` (up to the 300 s function limit),
5. records the result and emails the report.

Locally, `node-cron` runs the schedule inside the server process. It tolerates
a timer that is up to a minute late (`missedExecutionTolerance`), because a busy
audit can freeze the server for a moment and `node-cron` would otherwise skip
the run. It claims the scheduled time the same way before running, so with `USE_LIVE_DB=true` a local
server and Vercel can never both run (and email) the same scheduled time.

---

## Tech stack

| Layer | Technology |
|---|---|
| Frontend | HTML, CSS, vanilla JavaScript (no build step) |
| Backend | Node.js 24, Express 4 |
| Page scanning | Playwright 1.66 (local); playwright-core 1.66 + @sparticuz/chromium 158 (Vercel) |
| Dates | chrono-node, Luxon |
| Database | Supabase Postgres via `pg` (transaction pooler, port 6543); better-sqlite3 locally for screenshots |
| Serverless helpers | @vercel/functions (`waitUntil`, `attachDatabasePool`) |
| Scheduler | Supabase `pg_cron` + `pg_net` + Vault (production); node-cron (local) |
| Email | Nodemailer over SMTP |
| Reports | ExcelJS (.xlsx), CSV |
| Hosting | Vercel Hobby (free) with Fluid compute; automatic deploys from GitHub `main` |

All services run on free tiers. The only external dependency is the SMTP mail server.

---

## Project structure

```text
event-audit-tool/
├── api/
│   └── index.js                 # Vercel entry point (exports the Express app)
├── assets/                      # Logos / favicon (signed-in users only)
├── views/
│   ├── index.html               # Dashboard UI, sent by the server only after sign-in
│   └── admin.html               # Admin dashboard page (/admin)
├── public/
│   ├── login.html / login.css   # Sign-in page (no branding)
│   ├── festive.js / festive.css # Christmas / New Year look (ends after 6 Jan 2027)
│   ├── theme.js / dark.css      # Dark mode (header button, device setting, saved choice)
│   ├── print.css                # Print summary layout + shortcuts window
│   ├── admin.js / admin.css     # Admin dashboard (unlock, tiles, charts, activity, remove)
│   ├── admin-pro.css            # Admin premium look (hero, alerts, timeline, dialogs)
│   ├── workspace-pro.js / .css  # Audit workspace premium look (live Latest-audit card)
│   ├── styles.css
│   ├── header.js / header.css   # Shared header: navigation switcher, icon controls, account menu
│   ├── ui.css                   # Dashboard UI refresh: cards, headings, buttons, schedule form
│   ├── app.js                   # Frontend logic (audit, results, exports, schedule UI)
│   └── robots.txt               # Asks search engines not to index the tool
├── .github/workflows/
│   └── scheduled-audit-trigger.yml   # Backup trigger (GitHub Actions)
├── server.js                    # Express API, scanner, scheduler, email, reports
├── vercel.json                  # Routes, 300 s max duration, Chromium files, Fluid compute
├── package.json
└── README.md
```

Local-only, not committed: `.env`, `data/` (SQLite database, local schedule file,
screenshots).

The repo is **not published on GitHub Pages**. The two Pages workflows
(`static.yml`, `jekyll-gh-pages.yml`) that uploaded the whole repo as a public
site were removed. If a copy was published before, turn it off in the GitHub
repo → **Settings → Pages**.

---

## Run locally

**Requirements:** Node.js 24 (22.17+ also works), internet access.

```bash
npm install
npx playwright install chromium
cp .env.example .env    # or create .env by hand (see below)
npm start               # or: npm run dev  (restarts on file changes)
```

Open http://localhost:3000.

- **The local server is for testing and is kept apart from the live site.** Even
  when `.env` has `SUPABASE_DB_URL`, a local server does not use it: its schedule
  (`data/schedule.json`), audits and history stay in `data/event-audit.db`, and
  the schedule runs with `node-cron` while the server is running. A schedule saved
  locally never changes or triggers the live one, and the live schedule never runs
  on your computer. Local scheduled audits still email the recipients you enter
  locally (using the SMTP settings in `.env`).
- To connect a local server to the **live** database on purpose, add
  `USE_LIVE_DB=true` to `.env`. It then reads and writes the same schedule,
  audits and history as production. Even then, a scheduled time is claimed in the
  database first, so the local server and Vercel never both send the report.

---

## Environment variables

Set these in `.env` locally and in **Vercel → Settings → Environment Variables**
(Production) for the deployed app. Redeploy after changing them in Vercel.

| Variable | Required | Description |
|---|---|---|
| `SUPABASE_DB_URL` | Yes (Vercel) | Supabase **Transaction pooler** connection string (port `6543`), with the database password filled in. `POSTGRES_URL` or `DATABASE_URL` are also accepted. |
| `USE_LIVE_DB` | No (local only) | Leave unset or `false` to keep a local server separate from the live site (its own schedule, audits and history in `data/event-audit.db`). `true` connects a local server to the live database. Ignored on Vercel. |
| `CRON_SECRET` | Yes (Vercel) | Long random string. The trigger must send `Authorization: Bearer <CRON_SECRET>`. Generate one with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` |
| `SMTP_HOST` | Yes | SMTP server host |
| `SMTP_PORT` | Yes | Usually `587` (or `465` with `SMTP_SECURE=true`) |
| `SMTP_SECURE` | Yes | `true` for port 465, otherwise `false` |
| `SMTP_USER` | Yes | SMTP username |
| `SMTP_PASS` | Yes | SMTP password. For Gmail / Google Workspace use an **App Password** (16 letters, spaces optional) created in the **same account** as `SMTP_USER`. Deleting that app password stops all report emails, so create the new one first, update `.env` **and** Vercel, redeploy, then delete the old one. |
| `EMAIL_FROM` | Yes | Sender address shown on report emails |
| `SCHEDULE_TIMEZONE` | No | Default schedule timezone (default `Asia/Kolkata`) |
| `DEFAULT_EVENT_TZ` | No | Timezone for event dates without a zone (default `America/Chicago`) |
| `SCREENSHOT_RETENTION_DAYS` | No | Screenshot retention (default `30`) |
| `SCHEDULE_GRACE_MINUTES` | No | How late a trigger may arrive and still start a run (default `180`) |
| `SCAN_TIME_BUDGET_MS` | No | Time budget for one audit (default `230000` on Vercel) |
| `APP_PASSWORD` | Recommended | Team password for signing in. Empty = sign-in turned off. Changing it signs everyone out. |
| `ADMIN_PASSWORD` | No | Separate password for the admin dashboard (`/admin`), needed on top of the sign-in. Use a different one from `APP_PASSWORD`. Empty = admin dashboard turned off. |
| `APP_TOTP_SECRET` | No | Turns on two-step sign-in for the team login: after the password, an authenticator-app code is asked for. Make a key with `node scripts/totp-secret.js`. Empty = password only. |
| `ADMIN_TOTP_SECRET` | No | Same two-step code for the admin unlock. Empty = admin password only. |
| `ADMIN_SESSION_HOURS` | No | How long the admin unlock lasts (default `12`) |
| `ALLOWED_EMAIL_DOMAINS` | No | Comma-separated domains allowed to receive reports, e.g. `aristasystems.in,standardprocess.com`. Empty = any address. |
| `APP_URL` | Recommended | App address used in email links. Set it to `https://ecm-audit-tool.vercel.app` (no slash at the end). If empty, Vercel's default production domain is used. |
| `AUDIT_HISTORY_LIMIT` | No | Number of audits kept in history (default `10`) |
| `SESSION_TTL_HOURS` | No | How long a sign-in lasts (default `168` = 7 days) |

Notes:
- Use the **database password** from Supabase (Project Settings → Database), not
  your Supabase login password or API keys. Avoid `@ # / : ? %` in the password, or
  URL-encode them.
- Use the **pooler** connection string. The direct `db.<ref>.supabase.co:5432` host
  is IPv6-only and usually cannot be reached from Vercel.

---

## Deploy to Vercel

1. Import the GitHub repository into Vercel (no framework preset needed).
2. Add the environment variables above for **Production**.
3. Deploy. Every push to `main` deploys automatically.
4. Open `/api/health`. It should return `"ok": true` with
   `"database": { "connected": true }`.
5. Set up the scheduler trigger (next section).

`vercel.json` already sets the function `maxDuration` to 300 s (the Hobby
maximum), enables Fluid compute and includes the Chromium binary files.

If a push does not create a deployment, check Vercel → Settings → Git, or
redeploy from the Vercel dashboard.

---

## Scheduler setup (Supabase pg_cron)

Run once in **Supabase → SQL Editor**. Replace `<CRON_SECRET>` with the same value
as in Vercel. The trigger URL below already points to the production domain
`ecm-audit-tool.vercel.app`; if the domain ever changes, re-run step 3 with the new one.

```sql
-- 1. Enable the extensions (free plan)
create extension if not exists pg_cron with schema pg_catalog;
create extension if not exists pg_net  with schema extensions;

-- 2. Store the trigger secret encrypted in Vault
select vault.create_secret('<CRON_SECRET>', 'event_audit_cron_secret',
                           'Bearer token for the event audit trigger');

-- 3. Call the app every minute
select cron.schedule('event-audit-trigger', '* * * * *', $$
  select net.http_get(
    url := 'https://ecm-audit-tool.vercel.app/api/cron/scheduled-scan',
    headers := jsonb_build_object(
      'Authorization',
      'Bearer ' || (select decrypted_secret from vault.decrypted_secrets
                    where name = 'event_audit_cron_secret')
    ),
    timeout_milliseconds := 25000
  );
$$);

-- 4. (Recommended) keep the job history small
select cron.schedule('event-audit-purge-cron-history', '30 3 * * *',
  $$delete from cron.job_run_details where end_time < now() - interval '7 days'$$);
```

Useful queries:

```sql
select jobid, jobname, schedule, active from cron.job;                       -- jobs
select status, start_time from cron.job_run_details
  order by start_time desc limit 10;                                          -- recent runs
select status_code, content, created from net._http_response
  order by created desc limit 10;                                             -- app responses
```

If `CRON_SECRET` is changed, update it in Vercel **and** in Vault:

```sql
select vault.update_secret(
  (select id from vault.secrets where name = 'event_audit_cron_secret'),
  '<NEW_CRON_SECRET>');
```

**Backup trigger:** `.github/workflows/scheduled-audit-trigger.yml` can call the
same endpoint (repository secrets `APP_URL` and `CRON_SECRET`). GitHub often
delays or skips scheduled workflows on quiet repositories, so it is only a backup.
It can also be run manually from the Actions tab with **force** to run the saved
schedule immediately.

---

## API reference

| Method & path | Description |
|---|---|
| `POST /api/scan` | Run a manual audit. Body: `{ "url": "https://…" }`. Returns `409` while a scheduled audit is running and `429` (with `Retry-After: 30`) while another manual audit is running. |
| `GET /api/schedule` | Saved schedule, `enabled`, `running` and `nextRunAt`. |
| `POST /api/schedule` | Save or replace the schedule (`url`, `emails`, `frequency`, `dayOfWeek`, `dayOfMonth`, `time`, `timezone`, `format`). |
| `DELETE /api/schedule` | Disable the schedule. |
| `GET /api/schedule/latest` | Latest scheduled run (`running` / `completed` / `failed`) and the last trigger check. Polled by the UI every 3 s (1.5 s while a scheduled audit runs). |
| `GET /api/cron/scheduled-scan` | Trigger endpoint. Requires `Authorization: Bearer <CRON_SECRET>`. Runs the schedule if it is due and answers `202` immediately. `?wait=1` waits for the result; `?force=1` runs now even if not due. |
| `GET /api/screenshots/:eventId` | PNG screenshot of an expired event card. |
| `GET /api/history` | Latest audits (summary, newest first). |
| `GET /api/history/:id` | Full report of one audit, including which cards are new. |
| `GET /api/history/:id/export?format=&tz=` | Download the report of a saved audit (`xlsx-tabs`, `xlsx-single` or `csv`), the same file as the email attachment. |
| `POST /api/export` | Same, for results that are not in the history (body: `results`, `format`, `tz`). |
| `POST /api/login` / `POST /api/logout` / `GET /api/session` | Sign in, sign out, sign-in status. |
| `GET /api/health` | Configuration and database status (never returns secret values). |
| `GET /admin` | Admin dashboard page (redirects to sign-in when signed out). |
| `POST /api/admin/login` / `POST /api/admin/logout` / `GET /api/admin/session` | Unlock with the admin password, lock again, admin status. 10 wrong attempts from one address block it for 5 minutes. |
| `GET /api/admin/stats` | Totals per period, chart data, scheduled runs (due / ran / failed / missed) and recent activity. Returns `403` without the admin unlock. |
| `POST /api/admin/activity/remove` | Remove one activity entry. Body: `{ "id": 123 }` returns a preview and changes nothing; add `"confirm": true` to remove it (see *Remove an entry*). Admin unlock required; `409` while an audit is running. |
| `GET /api/admin/activity/removed` | The removed entries that can still be restored (newest first). Admin unlock required. |
| `POST /api/admin/activity/discard` | Delete one removal backup for good. Body: `{ "id": "<backup id>" }`; returns a count preview, add `"confirm": true` to delete. Admin unlock required. |
| `POST /api/admin/activity/restore` | Restore a removed entry. Body: `{ "id": "<backup id>" }` returns a preview; add `"confirm": true` to restore. Admin unlock required; `409` while an audit is running. |

When `APP_PASSWORD` is set, every `/api/` route except login, logout, session,
health and the cron trigger requires a signed-in session.

---

## Troubleshooting

| Symptom | Check / fix |
|---|---|
| "No database connection is configured on Vercel" | `SUPABASE_DB_URL` is missing or misnamed in Vercel, or the app was not redeployed. Check `/api/health`. |
| `password authentication failed` | Wrong database password in the connection string. Reset it in Supabase → Project Settings → Database. |
| "Scheduled audits are not being triggered" warning | The pg_cron job is missing or failing. Check `cron.job` and `net._http_response`. A `401` response means the Vault secret does not match `CRON_SECRET`. |
| Schedule saved but nothing happens | A schedule saved after its time today runs at the **next** occurrence. The "Next audit" line shows when. |
| Email fails with "Username and Password not accepted" (535) | The `SMTP_PASS` is wrong, was deleted, or belongs to a different Google account than `SMTP_USER`. Create an App Password in the `SMTP_USER` account, update `.env` **and** the Vercel variable, redeploy. A Workspace admin policy can also block app passwords. |
| Local audit says "Executable doesn't exist at …ms-playwright…" | `npm install` updated Playwright and the matching browser is not downloaded yet. Run `npx playwright install chromium` (if `npx` cannot find it: `node node_modules/playwright/cli.js install chromium`) and restart the server. |
| A local schedule did not run while an audit was busy | Fixed: the local timer now tolerates being up to a minute late. Restart an older local server to pick up the change. |
| Report email not received | Check Spam/Promotions. Vercel logs show `Email report sent successfully to …` when the SMTP server accepted it. |
| "bot protection did not let the scanner through" | The site served only its challenge page. Retry; if it persists, ask the web team to allow the scanner. |
| "The Events page did not show any event cards (tried twice)" or a "Scheduled Audit Not Completed" email | The page was slow or only partly loaded, usually a temporary website issue. Run a manual audit a few minutes later. Vercel logs show a `No event cards found: {...}` line with what the scanner saw. |
| The scheduled report arrives twice | A local server was running old code with the live database. Pull the latest code and restart it: a local server now uses its own test data unless `USE_LIVE_DB=true`, and never sends a second report for the same time. |
| Live schedule changed or disappeared after local testing | It was saved or disabled from a local server that used the live database. Save the real schedule again on the live site. |
| Local Recent Audits doesn't show the live audits | Expected: a local server keeps its own history. Open the live site to see live audits, or set `USE_LIVE_DB=true`. |
| Dashboard opens dark (or light) unexpectedly | It follows the device's dark/light setting until the 🌙 / ☀️ button is clicked once; after that the choice is remembered in that browser. Clearing the browser's site data resets it. |
| Ctrl+P prints the whole page instead of the summary | The summary prints only while an audit is shown in the dashboard. Open an audit first, or use the **Print summary** button. |
| Admin page says "turned off" | `ADMIN_PASSWORD` is not set in Vercel, or the app was not redeployed after adding it. |
| Admin totals look lower than expected | The activity log counts from when it started (plus the audits that were in history then). Downloads and schedule changes before that are not known. |
| A scheduled run shows as missed | No audit ran within 30 minutes of that time. Check the pg_cron job and Vercel logs for that time. Runs from the last 15 minutes are not judged yet. |
| Old behaviour after a deploy | Use the main domain `ecm-audit-tool.vercel.app` (not a `…-<hash>-…vercel.app` deployment URL) and press Ctrl+F5. |
| Chrome shows "Dangerous site" | You opened the old address `events-content-monitor.vercel.app`. Use **https://ecm-audit-tool.vercel.app/** instead. |
| Email "View report" link opens the old address | `APP_URL` in Vercel is missing or wrong. Set it to `https://ecm-audit-tool.vercel.app` and redeploy. |

Logs: Vercel dashboard → project → **Logs**. Every audit logs a
`Scan finished: {...}` line with timings.

---

## Known limitations

- One saved schedule at a time (saving replaces it).
- If the website tightens its bot protection, scans may be blocked.
- Vercel Hobby limits each run to 300 s; an audit currently takes about 45–60 s.
- First report emails may be filtered as spam.
