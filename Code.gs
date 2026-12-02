/**
 * grayQuest Payment Updation — Apps Script Backend (v3)
 * =====================================================
 *
 * Deploy this in your Google Sheet:
 *   1. Open the sheet
 *   2. Extensions → Apps Script
 *   3. Replace the default Code.gs with this file
 *   4. Save
 *   5. Deploy → New deployment → Type: Web app
 *      - Description: "Payment form backend v2"
 *      - Execute as: Me
 *      - Who has access: Anyone
 *   6. Copy the /exec URL — paste into CONFIG.SCRIPT_URL in the HTML
 *
 * If you change this code later, redeploy (Deploy → Manage deployments
 * → edit the existing deployment → New version) so the URL stays the same.
 *
 * Endpoints
 * ---------
 *   GET  ?action=pending   →  list of SPOCs with pending entries
 *                            (filtered to Finance Remark = "Please check my remark")
 *   GET  ?action=version   →  { ok, version, bulk } — quick check that the
 *                            latest code is the one that's deployed
 *   POST  body = JSON      →  appends a new submission to the sheet
 *                            - single entry (old format)   → 1 row
 *                            - with entries: [ ... ]       → 1 row per App ID line
 *
 * v3 changes
 * ----------
 *   - Bulk submissions. The payload may carry
 *       entries: [{ app_id, amount, payment_date, utr }, ...]
 *     The shared fields (email, method, received_from, source, payment_type,
 *     spoc_remark) are copied onto every row, so the sheet layout is exactly
 *     the same as before: one row = one App ID.
 *   - All-or-nothing: every line is validated first. If any line is wrong,
 *     nothing is written and the error says which line ("Line 3: ...").
 *   - The old single-entry format still works exactly as before.
 *   - Writes take a script lock, so two SPOCs submitting at the same second
 *     can never land on the same row.
 *   - The script only ever writes columns A–M (HEADERS below). Columns the
 *     finance team added to the right (PAY ID … LENDER) are never touched.
 *
 * v3.1 changes
 * ------------
 *   - New rows go right after the last row that has a Timestamp (column A),
 *     not after the last row with anything in it. Formulas the finance team
 *     drags down in their columns (e.g. LENDER in column X) no longer push
 *     submissions to the bottom of the sheet.
 *
 * v2 changes
 * ----------
 *   - Adds a 30-second CacheService layer in front of getPending_().
 *     The frontend now polls every 60s in the background, and many tabs
 *     may be open at once. This cache keeps execution time + quota low
 *     without making the data feel stale (cache busts on every POST so
 *     submissions always see fresh state).
 *   - Cache is invalidated whenever a submission is appended.
 *
 * Security note
 * -------------
 * "Anyone" access means the URL is the only secret. Don't post it publicly.
 * Sheet-level protection (set up via the Sheets UI) is what actually
 * controls who can edit which columns when employees open the sheet directly.
 */

// ============================================================
// CONFIG
// ============================================================
const SHEET_NAME = 'Submissions';

// Column order in the sheet. Don't reorder these without updating the script.
const HEADERS = [
  'Timestamp',
  'SPOC Email',
  'Payment Date',
  'App ID',
  'Amount',
  'Method',
  'UTR / Bank Reference',
  'Payment Received From',
  'Source Account',
  'Payment Type',
  'SPOC Remark',
  'Finance Remark',
  'Finance Team Remark'
];

// Finance Remark value that signals "SPOC needs to look at this".
// Stored uppercased for case-insensitive matching.
const PENDING_FINANCE_REMARK = 'PLEASE CHECK MY REMARK';

// Cache settings — keep pending list cached for 30s.
// Frontend auto-refreshes every 60s, so worst-case staleness in the UI is ~90s.
// In practice it's ~60s because the cache often warms between polls.
const CACHE_KEY = 'pending_v2';
const CACHE_TTL_SEC = 30;

// v3 — bulk submissions
const SCRIPT_VERSION = 3;
const MAX_BATCH_ROWS = 100;   // max App ID lines in one submission
const LOCK_WAIT_MS   = 30000; // how long a write waits if another write is in progress


// ============================================================
// HTTP HANDLERS
// ============================================================
function doGet(e) {
  try {
    const action = (e && e.parameter && e.parameter.action) || 'pending';
    if (action === 'pending') {
      return jsonOut_({ ok: true, data: getPendingCached_() });
    }
    if (action === 'version') {
      return jsonOut_({ ok: true, version: SCRIPT_VERSION, bulk: true, max_rows: MAX_BATCH_ROWS });
    }
    return jsonOut_({ ok: false, error: 'Unknown action: ' + action });
  } catch (err) {
    return jsonOut_({ ok: false, error: String(err && err.message || err) });
  }
}

function doPost(e) {
  try {
    if (!e || !e.postData || !e.postData.contents) {
      return jsonOut_({ ok: false, error: 'Empty request body' });
    }
    const data = JSON.parse(e.postData.contents);

    let result;
    if (Array.isArray(data.entries)) {
      // v3 bulk: one row per App ID line
      const rowNumbers = appendBatch_(data);
      result = {
        ok: true,
        ids: rowNumbers,
        count: rowNumbers.length,
        first: rowNumbers[0],
        last: rowNumbers[rowNumbers.length - 1]
      };
    } else {
      // Single entry — same request/response as v2
      result = { ok: true, id: appendSubmission_(data) };
    }

    // Bust the cache so the next pending fetch sees this row's state correctly.
    invalidatePendingCache_();

    return jsonOut_(result);
  } catch (err) {
    return jsonOut_({ ok: false, error: String(err && err.message || err) });
  }
}


// ============================================================
// CORE LOGIC
// ============================================================

/**
 * Cached wrapper around getPending_().
 * Reads from CacheService first; only hits the sheet if cache missed.
 */
function getPendingCached_() {
  const cache = CacheService.getScriptCache();
  const cached = cache.get(CACHE_KEY);
  if (cached) {
    try { return JSON.parse(cached); } catch (_) { /* fall through */ }
  }
  const fresh = getPending_();
  try {
    cache.put(CACHE_KEY, JSON.stringify(fresh), CACHE_TTL_SEC);
  } catch (_) {
    // Cache.put can fail if payload > 100KB. We just skip caching in that case.
  }
  return fresh;
}

function invalidatePendingCache_() {
  try { CacheService.getScriptCache().remove(CACHE_KEY); } catch (_) {}
}

/**
 * Reads the sheet, filters to entries where Finance Remark
 * matches PENDING_FINANCE_REMARK, groups by SPOC email,
 * returns sorted list with derived names and counts.
 */
function getPending_() {
  const sheet = getOrCreateSheet_();
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];

  const values = sheet
    .getRange(2, 1, lastRow - 1, HEADERS.length)
    .getValues();

  const emailIdx  = HEADERS.indexOf('SPOC Email');
  const remarkIdx = HEADERS.indexOf('Finance Remark');

  const grouped = {};

  for (let i = 0; i < values.length; i++) {
    const row = values[i];
    const remark = String(row[remarkIdx] || '').trim();
    if (remark.toUpperCase() !== PENDING_FINANCE_REMARK) continue;

    const email = String(row[emailIdx] || '').trim().toLowerCase();
    if (!email) continue;

    if (!grouped[email]) {
      grouped[email] = {
        email: email,
        name: deriveName_(email),
        count: 0,
        finance_remark: remark   // preserve original casing for display
      };
    }
    grouped[email].count++;
  }

  // Sort by highest count first, then name
  return Object.keys(grouped)
    .map(k => grouped[k])
    .sort((a, b) => (b.count - a.count) || a.name.localeCompare(b.name));
}

/**
 * Appends one submission row to the sheet.
 * Returns the row number it was written to.
 * (Same behaviour as v2 — now runs under a lock.)
 */
function appendSubmission_(data) {
  const sheet = getOrCreateSheet_();
  const row = buildRow_(data, new Date());
  return writeRows_(sheet, [row])[0];
}

/**
 * v3.1 — first free row for a new submission = the row after the last
 * row that has a Timestamp (column A).
 *
 * Why not appendRow()/getLastRow(): those look at EVERY column. When the
 * finance team drags a formula (e.g. the LENDER lookup in column X) down
 * past the data, the script used to skip all those rows and write at the
 * very bottom, leaving a big gap. Looking only at column A keeps entries
 * continuous, and new rows land on the pre-filled formula rows.
 */
function nextFormRow_(sheet) {
  const maxRows = sheet.getMaxRows();
  const bottom = sheet.getRange(maxRows, 1);
  if (bottom.getValue() !== '') return maxRows + 1;   // column A filled to the very end
  const last = bottom.getNextDataCell(SpreadsheetApp.Direction.UP).getRow();  // like Ctrl+↑
  return Math.max(last, 1) + 1;
}

/**
 * Writes rows (13 columns, A–M) starting at nextFormRow_(), under the lock.
 * Returns the row numbers written.
 */
function writeRows_(sheet, rows) {
  return withLock_(function () {
    const start = nextFormRow_(sheet);
    const missing = start + rows.length - 1 - sheet.getMaxRows();
    if (missing > 0) sheet.insertRowsAfter(sheet.getMaxRows(), missing);

    // Writes only columns A–M; finance columns to the right are untouched.
    sheet.getRange(start, 1, rows.length, HEADERS.length).setValues(rows);
    SpreadsheetApp.flush();
    return rows.map(function (_, i) { return start + i; });
  });
}

/**
 * v3 — appends a bulk submission: one row per entry in data.entries.
 * Shared fields on `data` are copied onto every row.
 * Validates ALL lines before writing anything (all-or-nothing).
 * Returns the row numbers written, in order.
 */
function appendBatch_(data) {
  const entries = data.entries;
  if (!entries.length) {
    throw new Error('No payment lines in the submission');
  }
  if (entries.length > MAX_BATCH_ROWS) {
    throw new Error('Too many lines (' + entries.length + '). Max ' +
                    MAX_BATCH_ROWS + ' per submission.');
  }

  const now = new Date();   // same Timestamp on every row of one bulk submission
  const rows = entries.map(function (entry, i) {
    const merged = Object.assign({}, data, entry || {});
    delete merged.entries;
    try {
      return buildRow_(merged, now);
    } catch (err) {
      throw new Error('Line ' + (i + 1) + ': ' + err.message);
    }
  });

  return writeRows_(getOrCreateSheet_(), rows);
}

/**
 * Validates one submission and returns the 13-column row for the sheet.
 * Validation rules are unchanged from v2.
 */
function buildRow_(data, timestamp) {
  // Light server-side validation — never trust the client.
  const required = ['email', 'payment_date', 'app_id', 'amount',
                    'method', 'utr', 'received_from', 'source', 'payment_type'];
  for (let i = 0; i < required.length; i++) {
    if (!data[required[i]] && data[required[i]] !== 0) {
      throw new Error('Missing required field: ' + required[i]);
    }
  }

  const amount = Number(data.amount);
  if (!isFinite(amount) || amount <= 0) {
    throw new Error('Invalid amount');
  }

  return [
    timestamp,                            // Timestamp (server clock)
    String(data.email).trim().toLowerCase(),
    data.payment_date,                    // YYYY-MM-DD string from <input type=date>
    String(data.app_id).trim(),
    amount,
    String(data.method).trim(),
    String(data.utr).trim(),
    String(data.received_from).trim(),
    String(data.source).trim(),
    String(data.payment_type).trim(),
    String(data.spoc_remark || '').trim(),
    '',  // Finance Remark — empty initially, finance fills later
    ''   // Finance Team Remark — empty initially
  ];
}

/**
 * Runs fn() while holding the script lock, so concurrent submissions
 * never write to the same row.
 */
function withLock_(fn) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(LOCK_WAIT_MS)) {
    throw new Error('Sheet is busy — please submit again in a few seconds');
  }
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}


// ============================================================
// HELPERS
// ============================================================

/**
 * Returns the Submissions sheet. Creates it (with headers) if missing.
 * Idempotent — safe to call on every request.
 */
function getOrCreateSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(SHEET_NAME);

  if (!sheet) {
    sheet = ss.insertSheet(SHEET_NAME);
  }

  // Ensure header row exists and matches expected schema
  const firstRow = sheet.getRange(1, 1, 1, HEADERS.length).getValues()[0];
  const headerMissing = firstRow.every(c => c === '' || c === null);
  if (headerMissing) {
    sheet
      .getRange(1, 1, 1, HEADERS.length)
      .setValues([HEADERS])
      .setFontWeight('bold')
      .setBackground('#DBEAFE')
      .setFontColor('#1E3A8A');
    sheet.setFrozenRows(1);
    sheet.autoResizeColumns(1, HEADERS.length);
  }

  return sheet;
}

/**
 * Best-effort name derivation from email.
 * priya.sharma@grayquest.com -> "Priya Sharma"
 * rohit_d@grayquest.com      -> "Rohit D"
 */
function deriveName_(email) {
  if (!email || email.indexOf('@') === -1) return email || '';
  const local = email.split('@')[0];
  return local
    .split(/[._\-]+/)
    .filter(Boolean)
    .map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(' ');
}

function jsonOut_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}


// ============================================================
// ONE-TIME SETUP HELPER (run from the Apps Script editor)
// ============================================================
/**
 * Run this once from the Apps Script editor to initialize the sheet
 * with the correct header row. Useful before doing the first deploy.
 */
function initSheet() {
  const sheet = getOrCreateSheet_();
  Logger.log('Sheet "' + SHEET_NAME + '" ready with ' + HEADERS.length + ' columns.');
  return sheet.getName();
}
