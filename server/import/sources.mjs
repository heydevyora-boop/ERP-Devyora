import { createHash } from 'node:crypto';
import ExcelJS from 'exceljs';
import { AppError } from '../errors.mjs';
import { MASTER_COLUMNS } from './mapping.mjs';
import { parseServiceAccount, googleAccessToken } from './googleAuth.mjs';

/* ============================================================
   READING THE SOURCE
   ============================================================
   Two adapters behind one shape, so the engine above does not
   care where rows came from:

       { sheetName, headers, rows, sourceRowsExpected, fingerprint }

   `sourceRowsExpected` is how many rows the SOURCE says it has.
   Null where it cannot say — and that null is what makes
   reconciliation report UNVERIFIED instead of PASSED. Guessing
   it from the number we happened to read would make the check
   tautological: of course we read everything we read.
   ============================================================ */

/* A spreadsheet cell is not a string. Formula injection works by
   persuading Excel to treat a value as a formula when the file is
   reopened -- =HYPERLINK(...), =cmd|..., +, -, @ at the start.

   TWO SEPARATE PROBLEMS, TWO SEPARATE ANSWERS:

   1. We must never EVALUATE one. exceljs hands a formula cell as
      { formula, result }; this takes the cached RESULT and
      discards the formula text. Nothing is computed.
   2. We must never hand one on in a form that something else
      evaluates. Any value that still begins with one of those
      characters is prefixed with an apostrophe, which is the
      spreadsheet convention for "this is text". */
const FORMULA_STARTERS = /^[=+\-@\t\r]/;

function sanitiseCell(value) {
  if (value === null || value === undefined) return '';

  // A formula cell: take the cached result, never the formula.
  if (typeof value === 'object') {
    if ('result' in value) return sanitiseCell(value.result);
    if ('text' in value) return sanitiseCell(value.text);
    if ('richText' in value) return sanitiseCell(value.richText.map((r) => r.text).join(''));
    if ('hyperlink' in value) return sanitiseCell(value.text ?? value.hyperlink);
    if (value instanceof Date) return value.toISOString();
    if ('error' in value) return '';          // #REF!, #DIV/0! and friends
    return '';
  }

  const text = String(value);
  // Control characters out; they break CSV exports and terminals
  // and have no business in a product name.
  const clean = text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim();

  return FORMULA_STARTERS.test(clean) ? "'" + clean : clean;
}

/** A stable hash of the whole source, to recognise a re-upload. */
function hashRows(rows) {
  const h = createHash('sha256');
  for (const row of rows) h.update(JSON.stringify(row));
  return h.digest('hex');
}

export const UPLOAD_LIMITS = {
  /* Fifteen megabytes. A catalogue export of a few thousand rows
     is well under one; anything far larger is either not what we
     think it is or will exhaust memory while being parsed, and
     refusing it is cheaper than finding out. */
  maxBytes: 15 * 1024 * 1024,
  extensions: ['.xlsx', '.xlsm', '.csv'],
  /* .xls is NOT accepted. The old binary format needs a different
     parser with a much worse security history, and the studio's
     pipeline writes neither. */
};

/**
 * Read an uploaded workbook.
 *
 * @param {Buffer} buffer
 * @param {string} filename
 * @param {string} [wantedSheet] which tab; the first by default
 */
export async function readUpload(buffer, filename, wantedSheet) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new AppError('The uploaded file is empty.', { status: 400, code: 'EMPTY_FILE' });
  }
  if (buffer.length > UPLOAD_LIMITS.maxBytes) {
    throw new AppError(
      'That file is ' + Math.round(buffer.length / 1048576) + ' MB. The limit is '
      + (UPLOAD_LIMITS.maxBytes / 1048576) + ' MB.',
      { status: 413, code: 'FILE_TOO_LARGE' },
    );
  }

  const lower = String(filename ?? '').toLowerCase();
  const extension = UPLOAD_LIMITS.extensions.find((e) => lower.endsWith(e));
  if (!extension) {
    throw new AppError(
      'Only ' + UPLOAD_LIMITS.extensions.join(', ') + ' files can be imported. '
      + '(.xls is not supported: the old binary format needs a different parser.)',
      { status: 415, code: 'UNSUPPORTED_FILE_TYPE' },
    );
  }

  const workbook = new ExcelJS.Workbook();
  try {
    if (extension === '.csv') {
      const { Readable } = await import('node:stream');
      await workbook.csv.read(Readable.from(buffer.toString('utf8')));
    } else {
      await workbook.xlsx.load(buffer);
    }
  } catch (cause) {
    /* A malformed workbook must not take the server down, and the
       parser's own message ("invalid signature: 0x74786574") helps
       nobody. */
    throw new AppError(
      'That file could not be read as a spreadsheet. It may be corrupt, '
      + 'password-protected, or not really a ' + extension + ' file.',
      { status: 422, code: 'UNREADABLE_FILE' },
    );
  }

  const sheet = wantedSheet
    ? workbook.worksheets.find((w) => w.name === wantedSheet)
    : workbook.worksheets[0];

  if (!sheet) {
    throw new AppError(
      'No sheet called "' + wantedSheet + '" in that file. It has: '
      + workbook.worksheets.map((w) => w.name).join(', ') + '.',
      { status: 422, code: 'SHEET_NOT_FOUND' },
    );
  }

  /* "Drive URL" is special: when the pipeline's sheet holds a Drive
     smart chip for this column and the sheet is then exported to
     .xlsx, Excel stores it as a hyperlink cell -- display TEXT (the
     file's own title, not a URL) plus a separate link TARGET (the
     real Drive URL). Every other column's display text is the
     right thing to read; this one column is the one case where the
     target, not the text, is the value this importer needs. Its
     column index is read off row 1 itself, not assumed from
     MASTER_COLUMNS, since an uploaded file's own column order is
     what actually governs which cell this is. */
  let driveUrlColIndex = null;
  const matrix = [];
  sheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    const values = [];
    row.eachCell({ includeEmpty: true }, (cell, col) => {
      if (rowNumber === 1) {
        const header = sanitiseCell(cell.value);
        if (header === 'Drive URL') driveUrlColIndex = col;
        values[col - 1] = header;
        return;
      }
      const raw = (col === driveUrlColIndex && cell.value && typeof cell.value === 'object' && 'hyperlink' in cell.value)
        ? cell.value.hyperlink
        : cell.value;
      values[col - 1] = sanitiseCell(raw);
    });
    for (let i = 0; i < values.length; i += 1) if (values[i] === undefined) values[i] = '';
    matrix.push(values);
  });

  if (matrix.length === 0) {
    throw new AppError('That sheet has no rows at all.', { status: 422, code: 'EMPTY_SHEET' });
  }

  const headers = matrix[0].map((h) => String(h ?? '').trim());
  const dataRows = matrix.slice(1).filter((r) => r.some((c) => String(c ?? '').trim() !== ''));

  const rows = dataRows.map((values, index) => {
    const record = {};
    headers.forEach((header, i) => { if (header) record[header] = values[i] ?? ''; });
    // Row 1 is the header, so the first data row is row 2 — the
    // number the person sees down the left of their spreadsheet.
    return { sourceRowNumber: index + 2, data: record };
  });

  return {
    sheetName: sheet.name,
    availableSheets: workbook.worksheets.map((w) => w.name),
    headers,
    rows,
    /* A FILE CAN SAY HOW MANY ROWS IT HAS: we hold the whole thing
       and counted them. Unlike a paged API, there is nothing left
       unread, so this is a real expected count and not a
       restatement of what we managed to get. */
    sourceRowsExpected: dataRows.length,
    fingerprint: createHash('sha256').update(buffer).digest('hex'),
    rowsFingerprint: hashRows(rows.map((r) => r.data)),
  };
}

/**
 * How well a file matches the catalogue pipeline's MASTER tab.
 *
 * Any spreadsheet can be uploaded; this says how much of it the
 * ERP recognises, so the preview can warn "this does not look
 * like the catalogue export" before anybody imports nine hundred
 * rows of something else.
 */
export function describeHeaders(headers) {
  const present = MASTER_COLUMNS.filter((c) => headers.includes(c));
  const missing = MASTER_COLUMNS.filter((c) => !headers.includes(c));
  const unknown = headers.filter((h) => h && !MASTER_COLUMNS.includes(h));
  return {
    recognised: present.length,
    expected: MASTER_COLUMNS.length,
    missingColumns: missing,
    unknownColumns: unknown,
    // The four the mapper cannot work without.
    hasEssentials: ['Brand', 'Product Name'].every((c) => headers.includes(c))
      && (headers.includes('Dimensions') || (headers.includes('Length') && headers.includes('Width'))),
    looksLikeMaster: present.length >= 8,
  };
}

/* ============================================================
   GOOGLE SHEETS — read live, via a service account
   ============================================================

   What it needs, exactly:
     ERP_GOOGLE_SHEET_ID        the spreadsheet to read
     ERP_GOOGLE_SERVICE_ACCOUNT the service-account JSON (the
                                whole key file Google gives you),
                                as a single-line string, with read
                                access to that spreadsheet

   Deliberately its OWN variables, not the catalogue pipeline's
   GOOGLE_SHEET_ID and GOOGLE_SERVICE_ACCOUNT_JSON. The ERP reads
   that sheet; it must never inherit the pipeline's WRITE
   credentials, because an ERP bug could then rewrite the
   catalogue the studio depends on. Granting this service account
   access is a SEPARATE step from setting these variables: open
   the spreadsheet, Share, and add the JSON's own "client_email"
   as at least a Viewer. Neither variable being set is enough on
   its own without that share.

   NO OAUTH LIBRARY: the JWT-bearer exchange (RFC 7523) is three
   fields, signed with Node's own `crypto`, so this stays a plain
   HTTPS call like every other adapter in this file rather than
   pulling in `googleapis`.

   READ-ONLY, deliberately: the requested scope is
   spreadsheets.readonly, so even a service account mistakenly
   granted Editor access on the sheet cannot be used by this code
   to change a single cell of it.
   ============================================================ */

const GOOGLE_SHEETS_SCOPE = 'https://www.googleapis.com/auth/spreadsheets.readonly';

export function googleSheetsConfig(wantedTab) {
  const spreadsheetId = process.env.ERP_GOOGLE_SHEET_ID || null;
  const credentials = process.env.ERP_GOOGLE_SERVICE_ACCOUNT || null;
  const missing = [];
  if (!spreadsheetId) missing.push('ERP_GOOGLE_SHEET_ID');
  if (!credentials) missing.push('ERP_GOOGLE_SERVICE_ACCOUNT');

  return {
    configured: missing.length === 0,
    missing,
    spreadsheetId,
    // An explicitly chosen tab (from listGoogleSheetTabs()'s own
    // list, via the same `sheetName` a person already uses to pick
    // an Excel tab) wins; ERP_GOOGLE_SHEET_TAB is only the default
    // when nobody picked one.
    /* The fallback is the tab the catalogue actually lives in now.
       It only applies when ERP_GOOGLE_SHEET_TAB is unset; "MASTER"
       was the tab before the sheet was reorganised, and leaving it
       as the default meant an unconfigured install silently read
       the old one. */
    sheetName: wantedTab || process.env.ERP_GOOGLE_SHEET_TAB || 'UNIFIED_PRODUCT_MASTER',
  };
}

/* A TAB'S NAME IS A RANGE, AND A RANGE HAS QUOTING RULES.
   The values endpoint takes A1 notation, where a bare word is a
   tab name but `Unified Product Master` is three of them and
   parses as nothing -- Google answers 400. A title has to be
   wrapped in single quotes for its spaces to survive, and a
   literal apostrophe inside it doubled. "MASTER" needed none of
   this, which is why the sheet import worked right up until the
   tab it reads was renamed to something with a space in it. */
function a1SheetRange(sheetName) {
  return "'" + String(sheetName).replace(/'/g, "''") + "'";
}

/** The sheet's used cells, as a plain 2-D array -- exactly the
 *  shape a spreadsheet UI shows, row 1 being the header row. */
async function fetchSheetValues(spreadsheetId, sheetName, accessToken, clientEmail) {
  const url = 'https://sheets.googleapis.com/v4/spreadsheets/' + encodeURIComponent(spreadsheetId)
    + '/values/' + encodeURIComponent(a1SheetRange(sheetName));

  let response;
  try {
    response = await fetch(url, { headers: { Authorization: 'Bearer ' + accessToken } });
  } catch (cause) {
    throw new AppError(
      'Could not reach the Google Sheets API (' + cause.message + ').',
      { status: 502, code: 'GOOGLE_SHEETS_UNREACHABLE' },
    );
  }

  if (response.status === 403) {
    throw new AppError(
      'Google denied access to spreadsheet ' + spreadsheetId + '. Open it, click Share, and add '
      + clientEmail + ' as at least a Viewer -- setting the environment variables is not enough '
      + 'on its own.',
      { status: 502, code: 'GOOGLE_SHEET_ACCESS_DENIED' },
    );
  }
  if (response.status === 404) {
    throw new AppError(
      'No spreadsheet ' + spreadsheetId + ', or no tab called "' + sheetName + '" in it. Check '
      + 'ERP_GOOGLE_SHEET_ID and ERP_GOOGLE_SHEET_TAB.',
      { status: 502, code: 'GOOGLE_SHEET_NOT_FOUND' },
    );
  }
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new AppError(
      'Google Sheets API error ' + response.status + ': ' + body.slice(0, 300),
      { status: 502, code: 'GOOGLE_SHEETS_API_ERROR' },
    );
  }

  const { values } = await response.json();
  return values ?? [];
}

/** The spreadsheet's own properties and the properties of each of
 *  its tabs -- a directory listing, not the cells. */
async function fetchSpreadsheetMeta(spreadsheetId, accessToken, clientEmail) {
  const url = 'https://sheets.googleapis.com/v4/spreadsheets/' + encodeURIComponent(spreadsheetId)
    + '?fields=' + encodeURIComponent('properties.title,sheets.properties(title,sheetId,index,gridProperties)');

  let response;
  try {
    response = await fetch(url, { headers: { Authorization: 'Bearer ' + accessToken } });
  } catch (cause) {
    throw new AppError(
      'Could not reach the Google Sheets API (' + cause.message + ').',
      { status: 502, code: 'GOOGLE_SHEETS_UNREACHABLE' },
    );
  }

  if (response.status === 403) {
    throw new AppError(
      'Google denied access to spreadsheet ' + spreadsheetId + '. Open it, click Share, and add '
      + clientEmail + ' as at least a Viewer.',
      { status: 502, code: 'GOOGLE_SHEET_ACCESS_DENIED' },
    );
  }
  if (response.status === 404) {
    throw new AppError(
      'No spreadsheet ' + spreadsheetId + '. Check ERP_GOOGLE_SHEET_ID.',
      { status: 502, code: 'GOOGLE_SHEET_NOT_FOUND' },
    );
  }
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new AppError(
      'Google Sheets API error ' + response.status + ': ' + body.slice(0, 300),
      { status: 502, code: 'GOOGLE_SHEETS_API_ERROR' },
    );
  }

  return response.json();
}

/* THE TAB THIS IS REALLY CALLED, NOT THE ONE SOMEBODY TYPED.
   ERP_GOOGLE_SHEET_TAB is typed by hand into a hosting
   dashboard, where "UNIFIED PRODUCT MASTER" is the natural way
   to write a tab actually titled "Unified Product Master".
   Google matches the title exactly, so that spelling finds
   nothing. Asking the spreadsheet what its tabs are called costs
   one small request per import and turns a dead run into the
   right tab -- and when nothing matches, into an error that
   names the tabs that do exist instead of leaving someone to
   guess. */
async function resolveSheetTitle(spreadsheetId, wanted, accessToken, clientEmail) {
  const meta = await fetchSpreadsheetMeta(spreadsheetId, accessToken, clientEmail);
  const titles = (meta.sheets ?? []).map((sheet) => sheet.properties?.title).filter(Boolean);

  const exact = titles.find((title) => title === wanted);
  if (exact) return exact;

  const folded = (value) => String(value).trim().toLowerCase().replace(/\s+/g, ' ');
  const loose = titles.find((title) => folded(title) === folded(wanted));
  if (loose) return loose;

  throw new AppError(
    'No tab called "' + wanted + '" in that spreadsheet. Its tabs are: '
    + (titles.length > 0 ? titles.map((t) => '"' + t + '"').join(', ') : '(none)')
    + '. Set ERP_GOOGLE_SHEET_TAB to one of those, spelled exactly as the tab is.',
    {
      status: 502,
      code: 'GOOGLE_SHEET_TAB_NOT_FOUND',
      details: { wanted, availableTabs: titles },
    },
  );
}

/**
 * Every tab the configured spreadsheet actually has, by name --
 * not assumed, not hardcoded to "MASTER". One metadata call
 * (`fields=sheets.properties.title`, nothing else: the full
 * `spreadsheets.get` response includes every cell of every tab,
 * which is the whole sheet for the price of a directory listing).
 *
 * Lets the import screen offer a tab picker instead of silently
 * reading whatever ERP_GOOGLE_SHEET_TAB says, and lets "Test
 * connection" prove the credential and the share both work
 * before anyone tries to read actual rows.
 */
export async function listGoogleSheetTabs() {
  const config = googleSheetsConfig();
  if (!config.spreadsheetId || !process.env.ERP_GOOGLE_SERVICE_ACCOUNT) {
    throw new AppError(
      'Google Sheets import is not configured. Missing: '
        + [!config.spreadsheetId && 'ERP_GOOGLE_SHEET_ID', !process.env.ERP_GOOGLE_SERVICE_ACCOUNT && 'ERP_GOOGLE_SERVICE_ACCOUNT'].filter(Boolean).join(', ') + '.',
      { status: 501, code: 'GOOGLE_SHEETS_NOT_AVAILABLE' },
    );
  }

  const serviceAccount = parseServiceAccount(process.env.ERP_GOOGLE_SERVICE_ACCOUNT);
  const accessToken = await googleAccessToken(serviceAccount, GOOGLE_SHEETS_SCOPE);
  const body = await fetchSpreadsheetMeta(config.spreadsheetId, accessToken, serviceAccount.client_email);
  return {
    spreadsheetTitle: body.properties?.title ?? null,
    tabs: (body.sheets ?? []).map((s) => ({
      title: s.properties.title,
      sheetId: s.properties.sheetId,
      index: s.properties.index,
      rowCount: s.properties.gridProperties?.rowCount ?? null,
      columnCount: s.properties.gridProperties?.columnCount ?? null,
      isConfiguredTab: s.properties.title === config.sheetName,
    })),
  };
}

export async function readGoogleSheet(wantedTab) {
  const config = googleSheetsConfig(wantedTab);
  if (!config.configured) {
    throw new AppError(
      'Google Sheets import is not configured. Missing: ' + config.missing.join(', ') + '. '
        + 'Export the MASTER tab to .xlsx or .csv and upload it instead.',
      {
        status: 501,
        code: 'GOOGLE_SHEETS_NOT_AVAILABLE',
        details: {
          missing: config.missing,
          expectedSheet: config.sheetName,
          expectedColumns: MASTER_COLUMNS,
          workaround: 'File > Download > Microsoft Excel (.xlsx), then upload it here.',
        },
      },
    );
  }

  const serviceAccount = parseServiceAccount(process.env.ERP_GOOGLE_SERVICE_ACCOUNT);
  const accessToken = await googleAccessToken(serviceAccount, GOOGLE_SHEETS_SCOPE);
  const sheetName = await resolveSheetTitle(config.spreadsheetId, config.sheetName, accessToken, serviceAccount.client_email);
  const values = await fetchSheetValues(config.spreadsheetId, sheetName, accessToken, serviceAccount.client_email);

  if (values.length === 0) {
    throw new AppError(
      'The "' + sheetName + '" tab has no rows at all -- Google answered, but the sheet is empty.',
      { status: 422, code: 'EMPTY_SHEET' },
    );
  }

  // Same sanitising every cell gets on the upload path -- a
  // formula-shaped string is just as dangerous read back out of
  // Sheets as read out of an .xlsx.
  const headers = (values[0] ?? []).map((h) => sanitiseCell(h));
  const dataRows = values.slice(1)
    .map((row) => row.map((cell) => sanitiseCell(cell)))
    .filter((r) => r.some((c) => c !== ''));

  const rows = dataRows.map((cells, index) => {
    const record = {};
    headers.forEach((header, i) => { if (header) record[header] = cells[i] ?? ''; });
    // Same rule as readUpload(): row 1 is the header, so the first
    // data row is row 2, matching what a person sees in the sheet.
    return { sourceRowNumber: index + 2, data: record };
  });

  return {
    sheetName,
    availableSheets: [sheetName],
    headers,
    rows,
    // The whole sheet was just read in one call, nothing paged or
    // left unread, so -- like readUpload() -- this is a real
    // expected count, not a restatement of what was read.
    sourceRowsExpected: dataRows.length,
    fingerprint: createHash('sha256').update(JSON.stringify(values)).digest('hex'),
  };
}
