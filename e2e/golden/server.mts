import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { MongoMemoryReplSet, MongoMemoryServer } from 'mongodb-memory-server';
import type { ChildProcess } from 'node:child_process';
import { COUNTED, createConfig } from './config.mts';
import { createFolder, stopMongo } from '../setup/mongo.js';
import { at, parse } from './json.mts';

const STARTUP_MS = 180_000;
/** Ports tried for one server before its start fails. */
const PORT_TRIES = 3;
/** MongoDB gets 10 seconds otherwise, which a busy machine can take. */
const MONGO_MS = 60_000;
/** What the child may keep of this process's environment: never a developer's credentials. */
const KEPT = ['PATH', 'HOME', 'TEMP', 'TMP', 'TMPDIR', 'SYSTEMROOT', 'USERPROFILE', 'LOCALAPPDATA'];

export const REDIS_URI = process.env.GOLDEN_REDIS_URI ?? 'redis://127.0.0.1:6379/15';
/** `E2E_REQUIRE_REDIS_STREAMS` stops a server that would fall back to memory. */
const REDIS = {
  USE_REDIS: 'true',
  USE_REDIS_STREAMS: 'true',
  E2E_REQUIRE_REDIS_STREAMS: 'true',
  REDIS_URI,
  REDIS_KEY_PREFIX: `golden-${randomBytes(6).toString('hex')}`,
};
/** Where the servers of this process keep their Redis keys. */
export const REDIS_KEY_PREFIX = REDIS.REDIS_KEY_PREFIX;

const secret = (bytes: number) => randomBytes(bytes).toString('hex');
/** The same for every server of this process, since two of them can be one installation. */
const SECRETS = {
  CREDS_KEY: secret(32),
  CREDS_IV: secret(16),
  JWT_SECRET: secret(32),
  JWT_REFRESH_SECRET: secret(32),
};

export async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  await new Promise((resolve) => server.close(resolve));
  if (address == null || typeof address === 'string') throw new Error('No free port');
  return address.port;
}

/** How a file's server differs from the plain one. */
export interface Setup {
  /** MongoDB as a replica set, which the app's transactions need. */
  replicated?: boolean;
  /** Run events and state in Redis, as behind more than one server, and not in memory. */
  redis?: boolean;
  /** Prompts stay the same from turn to turn (`promptCache.stableContext`). */
  stable?: boolean;
  /** How long a run waits for an approval. */
  approvalSeconds?: number;
  /**
   * Balances are checked, text is moderated, and an API key has few runs: one at once and 20 a
   * minute.
   */
  limited?: boolean;
  /** An API key's run may use only the MCP servers its owner approved for the key. */
  delegated?: boolean;
  /** The artifact library is on. */
  exhibits?: boolean;
  /** Its artifacts can be opened, which needs the built client. */
  shown?: boolean;
  /** Milliseconds added to each query, as with a database on another machine. */
  queryMs?: number;
  /** Milliseconds a run's server takes to let go of a run, after a pause was shown and saved. */
  drainMs?: number;
  /**
   * Agents may use memories. Instructions with the word `BLOCKED` and memories with the word
   * `UNWANTED` may not reach a model.
   */
  filtered?: boolean;
  /** Decisions on tool calls are recorded in the audit log. */
  audited?: boolean;
  /** Another checkout whose build this server runs, such as the one before a change. */
  root?: string;
  /** Agents may run code, in a stand-in for the code service (`code.mts`). */
  code?: boolean;
  /** An approval hook asks about `echo_mcp_plain`, and notes in this file whom it was built for. */
  hook?: string;
  /** Chats without a saved agent look into their files, in a stand-in (`search.mts`). */
  search?: boolean;
  /** Model specs are enforced, and only one names an agent: `OFFERED` in `config.mts`. */
  enforced?: boolean;
  /** Settings for counting MongoDB and Redis calls (`COUNTED` in `config.mts`). */
  counted?: boolean;
  /** Picks the port to serve on, in place of `freePort`. */
  port?: () => Promise<number>;
}

/** The real server in a process of its own, with a memory MongoDB and an empty home. */
export class Server {
  origin = '';
  mongo = '';
  /** Runs one pass of the schedule engine. */
  tick = '';
  /** The environment the server was started with, and the configuration it read. */
  env: Record<string, string | undefined> = {};
  config: unknown;
  private home = '';
  private child: ChildProcess | undefined;
  /** Owned here, not by the server, so it is stopped even when the server is killed. */
  private database: MongoMemoryServer | MongoMemoryReplSet | undefined;
  private setup: Setup;

  constructor(setup: Setup) {
    this.setup = setup;
  }

  /** With `first`, it is another server of the same installation: same database, same secrets. */
  async start(
    urls: { provider: string; mcp: string; code?: string; search?: string },
    first?: Server,
  ): Promise<void> {
    this.home = fs.mkdtempSync(path.join(os.tmpdir(), 'golden-'));
    const dist = path.join(this.home, 'dist');
    fs.mkdirSync(dist);
    fs.writeFileSync(
      path.join(dist, 'index.html'),
      '<!doctype html><html lang="en-US"><head><base href="/" /></head><body></body></html>',
    );
    const config = path.join(this.home, 'librechat.yaml');
    fs.writeFileSync(config, JSON.stringify(createConfig(urls, this.setup), null, 2));
    this.config = parse(fs.readFileSync(config, 'utf8'));

    this.mongo = first ? first.mongo : await this.createDatabase();

    const pick = this.setup.port ?? freePort;
    /* Another process can take a picked port before the server binds it. */
    for (let tries = 1; !(await this.launch(await pick(), urls)); tries++) {
      if (tries === PORT_TRIES) throw new Error(`Every port was taken:\n${this.tail()}`);
    }
    const written = parse(fs.readFileSync(path.join(this.home, 'runtime.json'), 'utf8'));
    this.tick = `http://127.0.0.1:${at(written, 'scheduleTickPort')}/tick`;
  }

  /** False when another process holds the port. Any other failure to start throws. */
  private async launch(
    port: number,
    urls: { provider: string; code?: string; search?: string },
  ): Promise<boolean> {
    this.origin = `http://127.0.0.1:${port}`;
    /* `boot.cjs` makes this link, and fails on one that an earlier try left. */
    fs.rmSync(path.join(this.home, 'exhibit'), { force: true });
    const log = fs.openSync(this.log, 'w');
    this.env = {
      ...environment(),
      GOLDEN_HOME: this.home,
      CONFIG_PATH: path.join(this.home, 'librechat.yaml'),
      LIBRECHAT_LOG_DIR: path.join(this.home, 'logs'),
      NODE_ENV: 'CI',
      HOST: '127.0.0.1',
      PORT: String(port),
      DOMAIN_CLIENT: this.origin,
      DOMAIN_SERVER: this.origin,
      MONGO_URI: this.mongo,
      E2E_USE_MEMORY_MONGO: 'false',
      E2E_RUNTIME_ENV_PATH: path.join(this.home, 'runtime.json'),
      E2E_SCHEDULE_TICK: 'true',
      ...(this.setup.redis && REDIS),
      ...(urls.code && {
        LIBRECHAT_CODE_BASEURL: urls.code,
        LIBRECHAT_CODE_API_KEY: 'golden-code-key',
      }),
      ...(urls.search && { RAG_API_URL: urls.search }),
      ...(this.setup.shown && { GOLDEN_CLIENT: 'true' }),
      ...(this.setup.queryMs && { E2E_LATENCY_MONGO_DELAY_MS: String(this.setup.queryMs) }),
      ...(this.setup.drainMs && { GOLDEN_DRAIN_MS: String(this.setup.drainMs) }),
      ...(this.setup.limited && {
        AGENT_RUN_KEY_MAX: '20',
        AGENT_RUN_CONCURRENT_MAX: '1',
        OPENAI_MODERATION: 'true',
        OPENAI_MODERATION_API_KEY: 'golden-provider-key',
        OPENAI_MODERATION_REVERSE_PROXY: `${urls.provider}/moderations`,
      }),
      ...(this.setup.counted && COUNTED.env),
    };
    const boot = this.setup.root
      ? path.join(path.resolve(this.setup.root), 'e2e', 'golden', 'boot.cjs')
      : path.join(import.meta.dirname, 'boot.cjs');
    this.child = spawn(process.execPath, [boot], {
      /* Away from the repository, where a developer's `.env` would be read. */
      cwd: this.home,
      stdio: ['ignore', log, log],
      env: this.env,
    });
    fs.closeSync(log);

    const deadline = Date.now() + STARTUP_MS;
    /* Whatever holds the port can answer `/readyz` too, so the server has to say it has it. */
    const listening = `Server listening at ${this.origin}`;
    while (!(this.printed(listening) && (await ready(this.origin)))) {
      if (this.child.exitCode != null) {
        if (this.printed(`EADDRINUSE: address already in use 127.0.0.1:${port}`)) return false;
        throw new Error(`Server exited early (code ${this.child.exitCode}):\n${this.tail()}`);
      }
      if (Date.now() > deadline) throw new Error(`Server did not start:\n${this.tail()}`);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return true;
  }

  private async createDatabase(): Promise<string> {
    const dbPath = await createFolder();
    this.database = this.setup.replicated
      ? await MongoMemoryReplSet.create({
          replSet: { count: 1, ip: '127.0.0.1' },
          instanceOpts: [{ dbPath, launchTimeout: MONGO_MS }],
        })
      : await MongoMemoryServer.create({
          instance: { dbPath, ip: '127.0.0.1', launchTimeout: MONGO_MS },
        });
    return this.database.getUri('golden');
  }

  /** Everything the server printed. */
  get log(): string {
    return path.join(this.home, 'server.log');
  }

  private printed(text: string): boolean {
    return fs.readFileSync(this.log, 'utf8').includes(text);
  }

  tail(lines = 60): string {
    return fs.readFileSync(this.log, 'utf8').split('\n').slice(-lines).join('\n');
  }

  async stop(): Promise<void> {
    const child = this.child;
    if (child && child.exitCode == null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGTERM');
      const force = setTimeout(() => child.kill('SIGKILL'), 10_000);
      await exited;
      clearTimeout(force);
    }
    if (this.database) await stopMongo(this.database);
    if (process.env.GOLDEN_KEEP === 'true') {
      console.log(`Kept ${this.home}`);
      return;
    }
    fs.rmSync(this.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

async function ready(origin: string): Promise<boolean> {
  try {
    return (await fetch(`${origin}/readyz`)).ok;
  } catch {
    return false;
  }
}

function environment(): NodeJS.ProcessEnv {
  const kept: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (KEPT.includes(key.toUpperCase()) || key.startsWith('MONGOMS_')) kept[key] = value;
  }
  return {
    ...kept,
    ...SECRETS,
    SESSION_EXPIRY: '3600000',
    REFRESH_TOKEN_EXPIRY: '3600000',
    ALLOW_EMAIL_LOGIN: 'true',
    ALLOW_REGISTRATION: 'true',
    ALLOW_UNVERIFIED_EMAIL_LOGIN: 'true',
    SEARCH: 'false',
    USE_REDIS: 'false',
    SCHEDULES_SINGLE_PROCESS: 'true',
    BAN_VIOLATIONS: 'false',
    /* A run of the suite starts more runs in a minute than a person would. */
    AGENT_RUN_USER_MAX: '10000',
    AGENT_RUN_KEY_MAX: '10000',
    LIMIT_CONCURRENT_MESSAGES: 'false',
    LIMIT_MESSAGE_IP: 'false',
    LIMIT_MESSAGE_USER: 'false',
  };
}
