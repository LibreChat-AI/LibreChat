import { BRIDGE_COMMAND_SECRETS_MAX_LENGTH } from '@librechat/code/secrets';
import type { CommandSecret } from '@librechat/code/secrets';
import type { AllMethods } from '@librechat/data-schemas';
import { decryptCredential } from '~/crypto/credentials';
import { SecretRefusal } from './refusal';

/** What the secrets of one command may take up. The rest of its sealed form is not theirs. */
const MAX_BYTES = Math.floor((BRIDGE_COMMAND_SECRETS_MAX_LENGTH * 3) / 4) - 512;

const sizeOf = (secret: CommandSecret): number => Buffer.byteLength(JSON.stringify(secret)) + 1;

/** The secrets that one command has room for, in their order, and the names of the others. */
export function takeFitting(secrets: CommandSecret[]): { fit: CommandSecret[]; left: string[] } {
  const fit: CommandSecret[] = [];
  const left: string[] = [];
  let room = MAX_BYTES;
  for (const secret of secrets) {
    const size = sizeOf(secret);
    if (size > room) {
      left.push(secret.name);
      continue;
    }
    room -= size;
    fit.push(secret);
  }
  return { fit, left };
}

type Values = Awaited<ReturnType<AllMethods['findSecretValues']>>;
type Stored = Values['own'][number] | Values['secrets'][number];

/** One that cannot be read reaches no command, and must not stop an editor from replacing it. */
async function measure({ name, hosts, value }: Stored): Promise<number> {
  const text = value && (await decryptCredential(value).catch(() => null));
  return text ? sizeOf({ name, hosts, value: text }) : 0;
}

/**
 * Refuses a value that leaves a command without room for all secrets of the agent. They count
 * whether or not coding tools use them, so that switching one on needs no other look. A change that
 * takes less room than before is always possible.
 */
export async function requireRoom(
  db: Pick<AllMethods, 'findSecretValues'>,
  { agentId, userId, isOwn }: { agentId: string; userId: string; isOwn: boolean },
  next: CommandSecret,
): Promise<void> {
  const { secrets, own } = await db.findSecretValues({ agentId, userId });
  const ownNames = new Set(own.map(({ name }) => name));
  /** What the person's own computer gets: their own values, and those of the agent they saved. */
  const personal = [
    ...own,
    ...secrets.filter(({ name, setBy }) => setBy === userId && !ownNames.has(name)),
  ];
  const added = sizeOf(next);
  const check = async (rows: Stored[]): Promise<void> => {
    const sizes = await Promise.all(
      rows.map(async (row) => ({ name: row.name, size: await measure(row) })),
    );
    const before = sizes.find(({ name }) => name === next.name)?.size ?? 0;
    const others = sizes.reduce((sum, { size }) => sum + size, 0) - before;
    if (added > before && others + added > MAX_BYTES) throw new SecretRefusal('values_too_long');
  };
  /** An editor's own value stays in use on their computer, whatever they save for the agent. */
  const usesNext = isOwn || !ownNames.has(next.name);
  await Promise.all([...(isOwn ? [] : [check(secrets)]), ...(usesNext ? [check(personal)] : [])]);
}
