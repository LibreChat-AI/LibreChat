import { join } from 'node:path';
import { rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { chmodSync, chownSync, mkdirSync, readdirSync, statSync, utimesSync } from 'node:fs';

/** Users without an account, whose numbers also exist in a container without `root` on its host. */
const FIRST_USER = 10_000;
const LAST_USER = 59_999;

const PERSON = 'person-';
const SHARED = 'server-';

/** A folder that only the programs of one server read, or of one server and person. */
export interface Place {
  folder: string;
  /** The user that owns it. Unset where this process cannot change users. */
  user?: number;
}

export interface Places {
  /** Creates the place on its first use. Every call needs one of `leave`. */
  enter: (server: string, person?: string) => Promise<Place>;
  /** Ends what is still running there once nobody is in it any more. */
  leave: (server: string, person?: string) => Promise<void>;
  /** Deletes the folders of persons that were not used for `keepMs`. */
  clean: () => Promise<void>;
}

export interface PlacesOptions {
  root: string;
  /** Gives each place a user of its own. Needs `root`. */
  separate: boolean;
  keepMs: number;
}

function nameOf(server: string, person?: string): string {
  const id = createHash('sha256')
    .update(JSON.stringify([server, person]))
    .digest('hex');
  const readable = server.replace(/[^\w.-]/g, '_').slice(0, 40);
  return `${person == null ? SHARED : PERSON}${readable}-${id.slice(0, 24)}`;
}

const LEAVE = `
const now = new Date();
try { require('fs').utimesSync(process.argv[1], now, now); } finally { process.kill(-1, 'SIGKILL'); }`;

/** Ends every process of a user, also those that a program left behind, and notes the time. */
function endAll(user: number, folder: string): Promise<void> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', LEAVE, folder], {
      env: {},
      cwd: '/',
      uid: user,
      gid: user,
      stdio: 'ignore',
    });
    child.once('error', () => resolve());
    child.once('close', () => resolve());
  });
}

const isTaken = (user: number): boolean => user >= FIRST_USER && user <= LAST_USER;

export function createPlaces({ root, separate, keepMs }: PlacesOptions): Places {
  mkdirSync(root, { recursive: true });
  /** The names in it say which servers there are. */
  if (separate) chmodSync(root, 0o711);
  const owners = new Map<string, number>();
  for (const name of readdirSync(root)) owners.set(name, statSync(join(root, name)).uid);
  let last = Math.max(FIRST_USER - 1, ...[...owners.values()].filter(isTaken));
  const guests = new Map<string, number>();
  const lines = new Map<string, Promise<unknown>>();

  /** One thing at a time in each place. */
  function inLine<T>(name: string, task: () => Promise<T>): Promise<T> {
    const result = (lines.get(name) ?? Promise.resolve()).then(task);
    const done = result
      .catch(() => undefined)
      .then(() => {
        if (lines.get(name) === done) lines.delete(name);
      });
    lines.set(name, done);
    return result;
  }

  /** The longest unused one, so that no file outside of the folders finds a new owner soon. */
  function nextUser(): number {
    const taken = new Set(owners.values());
    for (let tries = FIRST_USER; tries <= LAST_USER; tries++) {
      last = last >= LAST_USER ? FIRST_USER : last + 1;
      if (!taken.has(last)) return last;
    }
    throw new Error('There are too many folders of programs');
  }

  async function remove(name: string): Promise<void> {
    await rm(join(root, name), { recursive: true, force: true });
    owners.delete(name);
  }

  async function create(name: string): Promise<number> {
    /** Left by a start that was cut off, or by a service that could not change users. */
    await remove(name);
    const folder = join(root, name);
    const user = separate ? nextUser() : 0;
    for (const path of [folder, join(folder, 'tmp')]) mkdirSync(path, { mode: 0o700 });
    if (separate) {
      chownSync(join(folder, 'tmp'), user, user);
      chownSync(folder, user, user);
    }
    owners.set(name, user);
    return user;
  }

  const enter: Places['enter'] = (server, person) => {
    const name = nameOf(server, person);
    return inLine(name, async () => {
      const owner = owners.get(name);
      const isReady = owner != null && (isTaken(owner) || !separate);
      const user = isReady ? owner : await create(name);
      guests.set(name, (guests.get(name) ?? 0) + 1);
      return { folder: join(root, name), ...(separate && { user }) };
    });
  };

  const leave: Places['leave'] = (server, person) => {
    const name = nameOf(server, person);
    return inLine(name, async () => {
      const left = (guests.get(name) ?? 1) - 1;
      if (left > 0) return void guests.set(name, left);
      guests.delete(name);
      const user = owners.get(name);
      const folder = join(root, name);
      if (separate && user != null) return endAll(user, folder);
      const now = new Date();
      utimesSync(folder, now, now);
    });
  };

  async function clean(): Promise<void> {
    const names = [...owners.keys()].filter((name) => name.startsWith(PERSON));
    for (const name of names) {
      await inLine(name, async () => {
        if (guests.has(name)) return;
        const usedAt = statSync(join(root, name)).mtimeMs;
        if (Date.now() - usedAt >= keepMs) await remove(name);
      });
    }
  }

  return { enter, leave, clean };
}
