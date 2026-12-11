<<<<<<< HEAD
# Event Audit Tool

A standalone Node.js + Playwright application for scanning event cards on a public webpage.

## Requirements

- Node.js 20 or newer
- VS Code
- Internet access for the first-time dependency and browser installation

## Run locally

1. Open this folder in VS Code.
2. Open Terminal > New Terminal.
3. Install dependencies:

   ```bash
   npm install
   ```

4. Install the Playwright Chromium browser:

   ```bash
   npx playwright install chromium
   ```

5. Start the app:

   ```bash
   npm start
   ```

6. Open this address in your browser:

   `http://localhost:3000`

7. Paste the Events page URL and select **Scan Now**.

## What the first version does

- Opens the supplied URL using Playwright.
- Tries common tab controls and accordion controls.
- Extracts `.event-card` elements.
- Reads title, date, credit text, venue, description, registration link and a nearby hierarchy label.
- Marks cards as Expired, Upcoming or Needs review.
- Exports the results to CSV.

## Important first-version limitations

The Events page may use custom OroCommerce widgets, nested tabs, lazy loading or custom accordion controls. The scanner includes common interaction patterns, but the first run against the live page is a discovery test. If some tabs or accordions are missed, we will tune the Playwright selectors to the actual rendered page structure.

Date strings that cannot be confidently parsed are marked **Needs review** rather than guessed. The scanner is read-only and does not delete or update website content.

## Project structure

```text
event-audit-tool/
  public/
    index.html
    styles.css
    app.js
  package.json
  server.js
  README.md
```
=======
# Events-Content-Monitor
Web application for auditing event listings on target Events pages, tracking upcoming vs. expired events, filtering and inspecting audit findings, exporting Excel/CSV reports, and running scheduled scans with email delivery.
>>>>>>> 1aa21a122c87b82f8327bc9e5ac18524cdabe488
