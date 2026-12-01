import type { Callback, Install } from '../provider';
import type { App, AppConfig } from './app';

const INSTALLATION = /^[1-9][0-9]{0,15}$/;

/**
 * The authorization code and installation each callback carried, kept here and not on the value
 * handed out, so a callback `claim` is given can only be one `gitHubCallback` read.
 */
const codes = new WeakMap<Callback, { code: string; installation: string }>();

/** The installation id GitHub sent the Setup URL, as a string or a number. */
function installationOf(value: unknown): number | null {
  const text = typeof value === 'number' ? String(value) : value;
  if (typeof text !== 'string' || !INSTALLATION.test(text)) {
    return null;
  }
  const id = Number(text);
  return Number.isSafeInteger(id) ? id : null;
}

/**
 * What GitHub hands the app's Callback URL after an install: the installation's id and the
 * authorization `code` it issued for the admin. `null` when either does not read.
 */
export function gitHubCallback(body: Readonly<Record<string, unknown>>): Callback | null {
  const id = installationOf(body.installation);
  const code = body.code;
  if (id == null || typeof code !== 'string') {
    return null;
  }
  const installation = String(id);
  const callback: Callback = Object.freeze({ installation });
  codes.set(callback, { code, installation });
  return callback;
}

/**
 * Binding an install of the GitHub App. The install link is the app's own page, and the
 * authorize link its OAuth screen, for an admin whose install already exists. Two proofs are
 * GitHub's to give: the code, redeemed for the admin's token, proves the user owns the personal account or administers the organization holding the
 * installation, since the id alone could be anyone's installation of the app; and the app's
 * own token shows the installation is this app's.
 */
export function gitHubSetup(
  app: Pick<App, 'about' | 'owns' | 'installation'>,
  config: Pick<AppConfig, 'host'> & { client: NonNullable<AppConfig['client']> },
): Install {
  return {
    kind: 'install',
    async start(state) {
      const about = await app.about();
      if (!about.ok) {
        return about;
      }
      const query = encodeURIComponent(state);
      return {
        ok: true,
        value: {
          url: `${about.value.url}/installations/new?state=${query}`,
          authorize: `https://${config.host}/login/oauth/authorize?client_id=${encodeURIComponent(
            config.client.id,
          )}&state=${query}`,
        },
      };
    },
    async claim(callback) {
      const read = codes.get(callback);
      if (read == null) {
        throw new Error('claim takes only a callback that was read');
      }
      const { code, installation } = read;
      const id = Number(installation);
      const owned = await app.owns(code, id);
      if (!owned.ok) {
        return owned;
      }
      if (!owned.value) {
        return { ok: false, error: { code: 'inaccessible' } };
      }
      const reported = await app.installation(id);
      if (!reported.ok) {
        return reported;
      }
      const { account, suspended } = reported.value;
      return { ok: true, value: { installation, account, suspended } };
    },
  };
}
