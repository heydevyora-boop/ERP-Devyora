import { execFileSync, execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/*
 * Integration tests are deliberately restricted to a LOCAL PostgreSQL
 * database supplied through ERP_TEST_DATABASE_URL. They never derive a
 * test target from ERP_DATABASE_URL or ERP_DIRECT_URL (which may be live).
 */
const here = path.dirname(fileURLToPath(import.meta.url));
export const ERP_ROOT = path.resolve(here, '..', '..');

function readEnvFile(file) {
  try {
    const values = {};
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (!match) continue;
      values[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2');
    }
    return values;
  } catch {
    return {};
  }
}

function getTestUrl(name) {
  if (!/^devyora_erp_[a-z0-9_]*test[a-z0-9_]*$/i.test(name)) {
    throw new Error(`Refusing test database name "${name}". It must be a dedicated devyora_erp_*test* database.`);
  }

  const fileEnv = readEnvFile(path.join(ERP_ROOT, '.env'));
  const raw = process.env.ERP_TEST_DATABASE_URL || fileEnv.ERP_TEST_DATABASE_URL;
  if (!raw) {
    throw new Error(
      'ERP_TEST_DATABASE_URL is required. Configure it to a dedicated LOCAL PostgreSQL test database. ' +
      'The test suite will not derive a test URL from ERP_DATABASE_URL or ERP_DIRECT_URL.',
    );
  }

  const url = new URL(raw);
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) {
    throw new Error('ERP_TEST_DATABASE_URL must use the postgres:// or postgresql:// protocol.');
  }

  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!['localhost', '127.0.0.1', '::1'].includes(hostname)) {
    throw new Error(
      `Refusing non-local test database host "${hostname}". Integration tests are restricted to local PostgreSQL ` +
      'so they cannot drop or migrate a remote/production database.',
    );
  }

  // ERP_TEST_DATABASE_URL supplies the local connection (host, port,
  // credentials) that every suite's isolated database lives on; each
  // suite still gets its own database by swapping in its own name here,
  // the same way the suites themselves have always been structured.
  url.pathname = `/${encodeURIComponent(name)}`;

  return url;
}

/**
 * Set BOTH Prisma connection variables before importing db/client.mjs
 * or invoking Prisma CLI commands. The direct URL must not override the
 * isolated test database.
 */
export function useTestDatabase(name = 'devyora_erp_integration_test') {
  const url = getTestUrl(name).toString();
  process.env.ERP_DATABASE_URL = url;
  process.env.ERP_DIRECT_URL = url;
  return url;
}

/** Recreate only the explicitly configured local test database. */
export function resetTestDatabase(name = 'devyora_erp_integration_test') {
  const testUrl = getTestUrl(name);
  const adminUrl = new URL(testUrl);
  adminUrl.pathname = '/postgres';

  // Database names are constrained above to letters, digits and underscores.
  // psql errors are intentionally not swallowed: no migration/seed follows a failed reset.
  execFileSync('psql', [
    adminUrl.toString(),
    '-v', 'ON_ERROR_STOP=1',
    '-c', `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`,
  ], { cwd: ERP_ROOT, stdio: 'pipe' });

  execFileSync('psql', [
    adminUrl.toString(),
    '-v', 'ON_ERROR_STOP=1',
    '-c', `CREATE DATABASE "${name}"`,
  ], { cwd: ERP_ROOT, stdio: 'pipe' });
}

/** Apply the project's migrations to the isolated test database. */
export function migrate() {
  execSync('npx prisma migrate deploy', {
    cwd: ERP_ROOT,
    stdio: 'inherit',
    env: { ...process.env },
  });
}

/** Seed the isolated test database with the project's own seed. */
export function seed() {
  execSync('node prisma/seed.mjs', {
    cwd: ERP_ROOT,
    stdio: 'inherit',
    env: { ...process.env },
  });
}
