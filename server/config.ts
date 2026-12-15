/**
 * The API's environment variables, read the same way by main.ts and by the
 * Vite plugin. A value that cannot be meant is an error, not a silent default.
 *
 *   QUICKWB_DATA_DIR      where the database lives (default <repo>/data)
 *   QUICKWB_QUOTA_MB      storage per user in MiB (default 2048)
 *   QUICKWB_ALLOW_SIGNUP  "false" turns registration off
 *   QUICKWB_MAX_ACCOUNTS  registration stops at this many accounts (default 20)
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_MAX_USERS, DEFAULT_QUOTA_BYTES, type ApiOptions } from './api.ts';

export const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));

export function optionsFromEnv(env: Readonly<Record<string, string | undefined>>): ApiOptions {
  const quota = env['QUICKWB_QUOTA_MB']?.trim();
  const quotaBytes = quota ? Number(quota) * 1024 * 1024 : DEFAULT_QUOTA_BYTES;
  if (!Number.isFinite(quotaBytes) || quotaBytes < 0) {
    throw new Error(`QUICKWB_QUOTA_MB must be a number of megabytes, not "${quota}".`);
  }
  const accounts = env['QUICKWB_MAX_ACCOUNTS']?.trim();
  const maxUsers = accounts ? Number(accounts) : DEFAULT_MAX_USERS;
  if (!Number.isInteger(maxUsers) || maxUsers < 0) {
    throw new Error(`QUICKWB_MAX_ACCOUNTS must be a whole number, not "${accounts}".`);
  }
  return {
    dataDir: env['QUICKWB_DATA_DIR'] ? resolve(env['QUICKWB_DATA_DIR']) : resolve(REPO_ROOT, 'data'),
    quotaBytes,
    allowSignup: !/^(false|0|no|off)$/i.test(env['QUICKWB_ALLOW_SIGNUP']?.trim() ?? ''),
    maxUsers,
  };
}
