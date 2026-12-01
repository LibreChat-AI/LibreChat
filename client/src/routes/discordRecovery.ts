import { z } from 'zod';
import { channelSnowflakeSchema } from 'librechat-data-provider';
import { isSafeRedirect, SESSION_KEY } from '~/utils/redirect';

const resumePath = '/channels/discord/install/resume';
const storageKey = 'discord-install-return';
type Identity = { id: string; tenantId?: string };

export function installDestination(search: string) {
  const params = new URLSearchParams(search);
  const app = channelSnowflakeSchema.safeParse(params.get('applicationId'));
  const guild = params.get('installationId');
  if (!app.success || (guild !== null && !z.uuid().safeParse(guild).success)) return null;
  const input = { applicationId: app.data, ...(guild ? { installationId: guild } : {}) };
  const path = resumePath + '?' + new URLSearchParams(input);
  if (!isSafeRedirect(path) || search !== path.slice(resumePath.length)) return null;
  return { input, path };
}

const pending = z.tuple([z.string(), z.string(), z.string().nullable(), z.number().int()]);

export function rememberInstall(path: string, user: Identity, expiresAt: number): boolean {
  if (!path.startsWith(resumePath + '?') || !installDestination(path.slice(resumePath.length)))
    return false;
  try {
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) return false;
    sessionStorage.setItem(
      storageKey,
      JSON.stringify([path, user.id, user.tenantId ?? null, expiresAt]),
    );
    sessionStorage.setItem(SESSION_KEY, path);
    return true;
  } catch {
    return false;
  }
}

export function takeInstall(path: string, user: Identity): number | undefined {
  try {
    const saved = sessionStorage.getItem(storageKey);
    sessionStorage.removeItem(storageKey);
    if (!saved) return undefined;
    const [target, id, tenant, expiresAt] = pending.parse(JSON.parse(saved));
    if (
      target === path &&
      id === user.id &&
      tenant === (user.tenantId ?? null) &&
      Date.now() < expiresAt
    )
      return expiresAt;
  } catch {
    return undefined;
  }
}
