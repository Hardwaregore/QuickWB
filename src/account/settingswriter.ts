/**
 * Writes the Solve settings of a signed-in user to the server: one request at a
 * time, the latest value wins. A value that could not be written stays pending
 * until retry(). Nothing is sent unless verifyUser() confirms that the same user
 * is still signed in (another tab may have changed the cookie).
 *
 * When the stored settings could not be read at start (`storedKey` is given), an
 * empty key means "unknown" and the stored one is kept, until a key was written
 * here: from then on an empty one is "Remove key" and is sent.
 */
import type { AccountSettings } from '../../server/protocol';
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
  storedKey?: () => Promise<string>;
}): SettingsWriter {
  let latest: AccountSettings | null = null;
  let keyWritten = false;
  let chain = Promise.resolve();

  const push = async (): Promise<void> => {
    const settings = latest;
    if (!settings) return;
    try {
      if (!(await options.verifyUser())) throw new ApiFailure(401, 'unauthenticated', 'Signed in as someone else.');
      const unknown = options.storedKey && !keyWritten && settings.apiKey === '';
      await options.put(unknown ? { ...settings, apiKey: await options.storedKey!() } : settings);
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
      if (settings.apiKey !== '') keyWritten = true;
      queue();
    },
    retry: queue,
    get pending() {
      return latest !== null;
    },
    idle: () => chain,
  };
}
