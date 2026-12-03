import { createSign } from 'node:crypto';
import { AppError } from '../errors.mjs';

/* ============================================================
   ONE SERVICE ACCOUNT, SHARED — Sheets and Drive both read
   ============================================================
   Extracted from sources.mjs's original Google Sheets adapter
   (step 11) rather than duplicated: Drive needs the exact same
   JWT-bearer exchange (RFC 7523), signed the same way, against
   the same token endpoint, for the same service account -- the
   only thing that differs between the two callers is which scope
   they ask for. One failing auth path to understand, not two.

   STILL NO OAUTH LIBRARY: three JSON fields, signed with Node's
   own `crypto`, so both adapters stay a plain HTTPS call rather
   than pulling in `googleapis`.

   ERP_GOOGLE_SERVICE_ACCOUNT is reused for both — granting it
   access is still two separate steps per resource (Share the
   spreadsheet with its client_email; share the Drive root folder
   with it too), because a credential being configured says
   nothing about what it has actually been given access to.
   ============================================================ */

const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';

/** Parse and sanity-check ERP_GOOGLE_SERVICE_ACCOUNT. Thrown
 *  errors here mean the variable is set but not a usable key --
 *  different from "not configured at all". */
export function parseServiceAccount(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new AppError(
      'ERP_GOOGLE_SERVICE_ACCOUNT is set but is not valid JSON. Paste the whole key file '
      + 'Google gave you, as one line.',
      { status: 500, code: 'GOOGLE_SERVICE_ACCOUNT_INVALID' },
    );
  }
  if (!parsed.client_email || !parsed.private_key) {
    throw new AppError(
      'ERP_GOOGLE_SERVICE_ACCOUNT does not look like a service-account key: it is missing '
      + '"client_email" or "private_key".',
      { status: 500, code: 'GOOGLE_SERVICE_ACCOUNT_INVALID' },
    );
  }
  return parsed;
}

/** Exchange the service account's key for a short-lived access
 *  token for the given scope(s) (space-separated). No refresh
 *  token, no stored session: a fresh token per call, cheap and
 *  never stale between imports run hours apart. */
export async function googleAccessToken({ client_email: clientEmail, private_key: privateKey }, scope) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', typ: 'JWT' };
  const claims = {
    iss: clientEmail,
    scope,
    aud: GOOGLE_TOKEN_URL,
    iat: now,
    exp: now + 3600,
  };
  const unsigned = Buffer.from(JSON.stringify(header)).toString('base64url')
    + '.' + Buffer.from(JSON.stringify(claims)).toString('base64url');

  let signature;
  try {
    signature = createSign('RSA-SHA256').update(unsigned).sign(privateKey).toString('base64url');
  } catch (cause) {
    throw new AppError(
      'ERP_GOOGLE_SERVICE_ACCOUNT\'s "private_key" could not be used to sign a request (' + cause.message + '). '
      + 'Paste the key exactly as Google gave it, including the BEGIN/END PRIVATE KEY lines.',
      { status: 500, code: 'GOOGLE_SERVICE_ACCOUNT_INVALID' },
    );
  }

  let response;
  try {
    response = await fetch(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: unsigned + '.' + signature,
      }),
    });
  } catch (cause) {
    throw new AppError(
      'Could not reach Google to authenticate (' + cause.message + ').',
      { status: 502, code: 'GOOGLE_AUTH_UNREACHABLE' },
    );
  }

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new AppError(
      'Google refused to authenticate the ERP\'s service account (' + clientEmail + '): '
      + response.status + ' ' + body.slice(0, 300),
      { status: 502, code: 'GOOGLE_AUTH_FAILED' },
    );
  }
  const { access_token: accessToken } = await response.json();
  return accessToken;
}

/** Read and parse ERP_GOOGLE_SERVICE_ACCOUNT, or throw the same
 *  "not configured" shape every caller already renders. */
export function requireServiceAccount() {
  const raw = process.env.ERP_GOOGLE_SERVICE_ACCOUNT;
  if (!raw) {
    throw new AppError(
      'ERP_GOOGLE_SERVICE_ACCOUNT is not set.',
      { status: 501, code: 'GOOGLE_SERVICE_ACCOUNT_MISSING' },
    );
  }
  return parseServiceAccount(raw);
}
