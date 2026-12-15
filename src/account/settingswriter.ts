/**
 * Writes the Solve settings of a signed-in user to the server: one request at a
 * time, the latest value wins. A value that could not be written stays pending
 * until retry(). Nothing is sent unless verifyUser() confirms that the same user
 * is still signed in (another tab may have changed the cookie).
 *
 * When the stored settings could not be read at start (`stored` is given), what
 * the user saw were the defaults. So only what was set to something else here
 * replaces the stored value: an empty key, the default model and an absent
 * option mean "unknown" and keep what the server has. Once a field was set here,
 * later values of it are sent as they are (an empty key is then "Remove key").
 */
import type { AccountSettings } from '../../server/protocol';
import { DEFAULT_SOLVE_MODEL } from '../solve/types';
import { ApiFailure } from './api';

export interface SettingsWriter {
  write(settings: AccountSettings): void;
  retry(): void;
  /** True while the server does not have the latest value. */
  readonly pending: boolean;
  /** Resolves when nothing is in flight. */
  idle(): Promise<void>;
}

export function createSettingsWriter(options: {
  put: (settings: AccountSettings) => Promise<void>;
  verifyUser: () => Promise<boolean>;
  onError: (error: unknown) => void;
  stored?: () => Promise<AccountSettings | null>;
}): SettingsWriter {
  let latest: AccountSettings | null = null;
  /** Fields set here to something the user chose (see the file comment). */
  const chosen = new Set<string>();
  let chain = Promise.resolve();

  /** `settings` over `kept`, field by field, as far as they were chosen here. */
  const merge = (kept: AccountSettings | null, settings: AccountSettings): AccountSettings => {
    const out: Record<string, unknown> = { ...kept };
    for (const [field, value] of Object.entries(settings)) if (chosen.has(field)) out[field] = value;
    // Chosen before and absent now: back to the default.
    for (const field of chosen) if (!(field in settings)) delete out[field];
    out.apiKey ??= settings.apiKey;
    out.model ??= settings.model;
    return out as unknown as AccountSettings;
  };

  const push = async (): Promise<void> => {
    const settings = latest;
    if (!settings) return;
    try {
      if (!(await options.verifyUser())) throw new ApiFailure(401, 'unauthenticated', 'Signed in as someone else.');
      await options.put(options.stored ? merge(await options.stored(), settings) : settings);
      if (latest === settings) latest = null;
    } catch (err) {
      options.onError(err);
    }
  };
  const queue = (): void => {
    chain = chain.then(push).catch(() => undefined);
  };

  return {
    write(settings) {
      latest = settings;
      for (const [field, value] of Object.entries(settings)) {
        const unseen = field === 'apiKey' ? value === '' : field === 'model' ? value === DEFAULT_SOLVE_MODEL : false;
        if (!unseen) chosen.add(field);
      }
      queue();
    },
    retry: queue,
    get pending() {
      return latest !== null;
    },
    idle: () => chain,
  };
}
