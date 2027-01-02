import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes, randomInt } from 'node:crypto';
import { MongoClient } from 'mongodb';
import { MongoMemoryReplSet, MongoMemoryServer } from 'mongodb-memory-server';
import type { ChildProcess } from 'node:child_process';
import { createFolder, stopMongo } from '../setup/mongo.js';
import { COUNTED, createConfig, SPLIT } from './config.mts';
import { Link } from './link.mts';
import { at, parse } from './json.mts';
import { CLIENT } from './idp.mts';

const STARTUP_MS = 180_000;
/** Ports tried for one server or database before its start fails. */
const PORT_TRIES = 3;
/**
 * Below the ports that Linux, macOS and Windows give to connections and to listeners that ask for
 * any port. The system gives none of these away while the process that had it is started again.
 */
const PORTS = { from: 20_000, to: 32_768 };
/** MongoDB gets 10 seconds otherwise, which a busy machine can take. */
const MONGO_MS = 60_000;
/** What the child may keep of this process's environment: never a developer's credentials. */
const KEPT = [
  'PATH',
  'HOME',
  'TEMP',
  'TMP',
  'TMPDIR',
  'SYSTEMROOT',
  'USERPROFILE',
  'LOCALAPPDATA',
  'PATHEXT',
];

/** What the gateway of a Slack connection shows for itself. */
export const CHANNEL_TOKEN = 'golden-channel-service-token-golden';
/** The same of the gateway for Discord. */
export const DISCORD_TOKEN = 'golden-discord-service-token-golden';
export const REDIS_URI = process.env.GOLDEN_REDIS_URI ?? 'redis://127.0.0.1:6379/15';
/** `E2E_REQUIRE_REDIS_STREAMS` stops a server that would fall back to memory. */
const REDIS = {
  USE_REDIS: 'true',
  USE_REDIS_STREAMS: 'true',
  E2E_REQUIRE_REDIS_STREAMS: 'true',
  REDIS_URI,
};

/** Runs of the agents API execute in a second process, in every file (`npm run e2e:golden:host`). */
export const HOSTED = process.env.GOLDEN_HOST === 'true';
/** Whether programs run in the program service. */
export const SERVED = process.env.GOLDEN_SERVICE === 'true';

/** What a handed-over run may look for on its request, or in its settings, and not find. */
const UNSET = new Set<string>([
  /* Sent along when the web process has them (`RunCaller`); a queued run has a stored key. */
  'field tenantId',
  'field apiKeyId',
  'field apiKeyBound',
  'field apiKeyMCPStrict',
  'field apiKeyOwnChatsOnly',
  /* Handed over when the caller sends it there. The web chat uses the body and a header. */
  'query generationProtocolVersion',
  /* Set by the run itself, after the place where it is handed over. */
  'field observedHistory',
  'field chatProjectContext',
  'field resolvedConversation',
  'field conversationCreatedAt',
  'field reasoningOverrideBase',
  'field codeWorkspaceInheritance',
  'field chatProjectFiles',
  'field chatProjectFilesPromise',
  'field chatProjectContextResourcesPromise',
  'field chatProjectContextPromise',
  'field turnContextUpdates',
  'field resumeReplayed',
  'field historyBranch',
  'field resolvedAddedAgent',
  'field _agentEventActionObserver',
  /* Kept for one request, and filled again on the other side. */
  'field __librechatRequestRoleCache',
  'field __librechatRequestPermissionCache',
  /* A browser's session stays in the web process, which is asked for its tokens. */
  'field session',
  /* Nothing sets it; the id of a request is `requestId`. */
  'field id',
  /* Set only where a person calls a tool without a run. */
  'field fileRetentionSource',
  /* Node asks every stream whether it can be written to, and a request cannot. */
  'field writable',
  'field _writableState',
  /* Looked at as the process starts, which it does not do with one of them. */
  'setting OPENID_CLIENT_SECRET',
  'setting OPENID_SESSION_SECRET',
  /* Read as the service that renews a session is loaded. Its use would read OPENID_REUSE_TOKENS. */
  'setting OPENID_REFRESH_BRIDGE_GRACE_MS',
  /* Read as the sign-in of the agent API is loaded. Only the web process checks tokens with it. */
  'setting OPENID_CLIENT_ID',
]);

const secret = (bytes: number) => randomBytes(bytes).toString('hex');
/** The same for every server of this process, since two of them can be one installation. */
const SECRETS = {
  CREDS_KEY: secret(32),
  CREDS_IV: secret(16),
  JWT_SECRET: secret(32),
  JWT_REFRESH_SECRET: secret(32),
};
/** What signs people in, and what opens stored secrets. The process that executes runs refuses it. */
const LOGIN = {
  CREDS_KEY: undefined,
  CREDS_IV: undefined,
  JWT_SECRET: undefined,
  JWT_REFRESH_SECRET: undefined,
  RAG_JWT_SECRET: undefined,
  CODEAPI_JWT_PRIVATE_KEY: undefined,
  CHANNEL_SERVICE_TOKEN: undefined,
  GOLDEN_MACHINE_TOKEN: undefined,
  GOLDEN_SPLIT: undefined,
};
/** The settings of the OpenID sign-in, which is the web process's as well. */
const signsIn = (name: string) => name.startsWith('OPENID_') || name.startsWith('ALLOW_SOCIAL_');
/** Signs people in to the code service, where a setup has it check them. */
const CODE_KEY = generateKeyPairSync('ed25519')
  .privateKey.export({ type: 'pkcs8', format: 'pem' })
  .toString();
const SIGNING = { AGENT_SIGNING_KEY: secret(32), RAG_JWT_SECRET: secret(32) };

export async function freePort(): Promise<number> {
  for (let tries = 1; ; tries++) {
    const port = randomInt(PORTS.from, PORTS.to);
    const server = net.createServer().listen(port, '127.0.0.1');
    try {
      await once(server, 'listening');
    } catch (error) {
      if (tries === 20) throw error;
      continue;
    }
    await new Promise((resolve) => server.close(resolve));
    return port;
  }
}

/** Starts a database, which picks a port that another process can take before it is bound. */
export async function startDatabase<T>(create: () => Promise<T>): Promise<T> {
  for (let tries = 1; ; tries++) {
    try {
      return await create();
    } catch (error) {
      if (tries === PORT_TRIES || !portTaken(error)) throw error;
    }
  }
}

/** MongoDB prints that the port is in use and exits with 48. Whichever is seen first is reported. */
const portTaken = (error: unknown): boolean =>
  error instanceof Error &&
  /^Port "\d+" already in use$|^Instance closed unexpectedly with code "48"/.test(error.message);

/** What the server talks to. */
export interface Urls {
  provider: string;
  mcp: string;
  code?: string;
  search?: string;
  /** The card of an agent on another system. */
  partner?: string;
  /** Its OpenID provider, and the certificate that one shows. */
  identity?: { issuer: string; ca: string };
  /** Where a person signs in for an action, and the certificate that one shows. */
  service?: { issuer: string; ca: string };
  /** The service that a person's computer is connected to. */
  machine?: string;
}

/** How a file's server differs from the plain one. */
export interface Setup {
  /** MongoDB as a replica set, which the app's transactions need. */
  replicated?: boolean;
  /** Run events and state in Redis, as behind more than one server, and not in memory. */
  redis?: boolean;
  /** Runs of the agents API execute in a process of their own, which needs `redis`. */
  host?: boolean;
  /** With `host`: the minutes that queued runs wait for that process (`startWithinMinutes`). */
  waits?: number;
  /** Prompts stay the same from turn to turn (`promptCache.stableContext`). */
  stable?: boolean;
  /** Models may say with a call what it is for (the `tool_intents` capability). */
  labelled?: boolean;
  /** Prompts state when each message of the person was sent (`promptMessageTimestamps`). */
  timed?: boolean;
  /** How long a run waits for an approval. */
  approvalSeconds?: number;
  /**
   * Balances are checked, text is moderated, and an API key has few runs: one at once and 20 a
   * minute. Agents can run on another system (`partner.mts`).
   */
  limited?: boolean;
  /** An API key's run may use only the MCP servers its owner approved for the key. */
  delegated?: boolean;
  /** The artifact library is on. */
  exhibits?: boolean;
  /** Its artifacts can be opened, which needs the built client. */
  shown?: boolean;
  /** Chats show what an answer cost (`interface.contextCost`). */
  priced?: boolean;
  /** Milliseconds added to each query, as with a database on another machine. */
  queryMs?: number;
  /** Milliseconds a run of the agents API waits for its background commands (`runEndWaitMs`). */
  runEndMs?: number;
  /** Characters kept of a running API answer until its chat is opened (`liveAnswer.maxRunChars`). */
  liveChars?: number;
  /** Milliseconds a run's server takes to let go of a run, after a pause was shown and saved. */
  drainMs?: number;
  /** Runs can be held just before they start (`hold`), and count as lost after 75 seconds. */
  holds?: boolean;
  /** A run's server never finds the running answer in its memory (`rebuilt.test.mts`). */
  forgets?: boolean;
  /**
   * Agents may use memories. Instructions with the word `BLOCKED` and memories with the word
   * `UNWANTED` may not reach a model. With `asking`, neither may an answer to a tool with `BLOCKED`.
   */
  filtered?: boolean;
  /** `REPORTED` in messages, files and what goes to and comes from tools is reported, not refused. */
  reported?: boolean;
  /** Addresses in a person's own text are replaced before anything reads it. */
  redacted?: boolean;
  /** A schedule may write into a chat that exists. */
  fixed?: boolean;
  /**
   * Agents can be asked in Slack, whose gateway a test plays (`slack.mts`). With `webhook` it is the
   * real program, and the test plays Slack (`channels/gateway.mts`).
   */
  slack?: boolean | 'webhook';
  /** Agents can be asked in Discord, through its gateway and a worker (`channels/discord.test.mts`). */
  discord?: boolean;
  /** Decisions on tool calls are recorded in the audit log. */
  audited?: boolean;
  /** Another checkout whose build this server runs, such as the one before a change. */
  root?: string;
  /** With `host`: the connections to that process can be cut (`link.mts`). */
  linked?: boolean;
  /** The second violation of a person bans them. */
  banned?: boolean;
  /** Messages a person may send in a minute. */
  messages?: number;
  /** Agents may run code, in a stand-in for the code service (`code.mts`). */
  code?: boolean;
  /** An approval hook asks about `echo_mcp_plain`, and notes in this file whom it was built for. */
  hook?: string;
  /**
   * Chats without a saved agent look into their files, in a stand-in (`search.mts`): with the File
   * Search tool, or with the whole text in the prompt (`RAG_USE_FULL_CONTEXT`).
   */
  search?: 'tool' | 'whole';
  /** Model specs are enforced, and only one names an agent: `OFFERED` in `config.mts`. */
  enforced?: boolean;
  /** People can sign in with OpenID (`idp.mts`), and an MCP server wants their token exchanged. */
  signIn?: boolean;
  /** With `signIn`: the sign-in for runs without the person is asked for only when used. */
  needed?: boolean;
  /** A person's own provider key (`OWN` in `config.mts`), actions, and a signed-in code service. */
  stored?: boolean;
  /** Automations ask their owner which tools they may use, and events are accepted. */
  granted?: boolean;
  /**
   * What few deployments turn on: agents that build agents, approvals an agent asks for and
   * remembers, and counts of what is used. Nothing caches the groups a person is in.
   */
  rare?: boolean;
  /** An MCP server is there whose tools ask the person something (`/asking` in `mcp.mts`). */
  asking?: boolean;
  /**
   * Every tool that changes something of the person's is there, and no rule lets one run unasked.
   * Actions may reach the provider's address and no other.
   */
  bounded?: boolean;
  /**
   * With `bounded`: the person has connected computers (`machine.mts`), and the model `other` keeps
   * what it learns of them.
   */
  personal?: boolean;
  /** MCP servers that are programs, which note their starts in this file. */
  programs?: string;
  /** The packages in `plugins`, or in `portable`, are installed, and their programs may run. */
  plugins?: boolean | 'portable';
  /** Nothing runs without every guard that they declare. */
  guarded?: boolean;
  /** Settings for counting MongoDB and Redis calls (`COUNTED` in `config.mts`). */
  counted?: boolean;
  /** Picks the port to serve on, in place of `freePort`. */
  port?: () => Promise<number>;
}

/** The real server in a process of its own, with a memory MongoDB and an empty home. */
export class Server {
  origin = '';
  /** Where the process that executes API runs listens, with `host`. */
  host = '';
  /** With `linked`: stands before `host`. */
  link: Link | undefined;
  mongo = '';
  /** Starts its Redis keys. An installation with another database must not find its runs. */
  prefix = '';
  /** The database as the process that executes runs may use it. */
  private limited = '';
  /** Where in the log the last `startHost` begins. */
  private restarted = 0;
  /** Runs one pass of the schedule engine. */
  tick = '';
  /** The environment the server was started with, and the configuration it read. */
  env: Record<string, string | undefined> = {};
  /** What the process that executes runs was started with, when there is one. */
  hostEnv: Record<string, string | undefined> = {};
  config: unknown;
  private home = '';
  private serviceUrl = '';
  private child: ChildProcess | undefined;
  private runner: ChildProcess | undefined;
  /** Runs the programs of MCP servers, with `SERVED`. */
  private service: ChildProcess | undefined;
  private boot = '';
  /** Owned here, not by the server, so it is stopped even when the server is killed. */
  private database: MongoMemoryServer | MongoMemoryReplSet | undefined;
  private setup: Setup;

  constructor(setup: Setup) {
    this.setup = HOSTED ? { ...setup, host: true, redis: true } : setup;
  }

  /** With `first`, it is another server of the same installation: same database, same secrets. */
  async start(urls: Urls, first?: Server): Promise<void> {
    this.home = fs.mkdtempSync(path.join(os.tmpdir(), 'golden-'));
    const dist = path.join(this.home, 'dist');
    fs.mkdirSync(dist);
    fs.writeFileSync(
      path.join(dist, 'index.html'),
      '<!doctype html><html lang="en-US"><head><base href="/" /></head><body></body></html>',
    );
    if (this.setup.host) {
      fs.writeFileSync(this.tokenFile, secret(32));
      /* The web process's own file, which the other process must not read. */
      const file = Object.entries(SECRETS).map(([name, value]) => `${name}=${value}\n`);
      fs.writeFileSync(path.join(this.home, '.env'), file.join(''));
    }
    if (this.setup.linked) {
      this.link = new Link(() => this.host);
      await this.link.start();
    }
    this.mongo = first ? first.mongo : await this.createDatabase();
    this.prefix = first ? first.prefix : `golden-${randomBytes(6).toString('hex')}`;
    this.limited = first?.limited ?? '';

    const pick = this.setup.port ?? freePort;
    /* Another process can take a picked port before the server binds it. */
    for (let tries = 1; !(await this.launch(await pick(), urls)); tries++) {
      if (tries === PORT_TRIES) throw new Error(`Every port was taken:\n${this.tail()}`);
    }
    const written = parse(fs.readFileSync(path.join(this.home, 'runtime.json'), 'utf8'));
    this.tick = `http://127.0.0.1:${at(written, 'scheduleTickPort')}/tick`;
  }

  /** False when another process holds a port. Any other failure to start throws. */
  private async launch(port: number, urls: Urls): Promise<boolean> {
    this.origin = `http://127.0.0.1:${port}`;
    if (this.setup.host) this.host = `http://127.0.0.1:${await freePort()}`;
    /* `boot.cjs` makes this link, and fails on one that an earlier try left. */
    fs.rmSync(path.join(this.home, 'exhibit'), { force: true });
    fs.writeFileSync(this.log, '');
    const service = this.setup.programs && SERVED ? await this.startService() : {};
    const { origin, host, tokenFile } = this;
    /* As the default: a subagent in the background goes on after its turn. */
    const ticketGraceMs = this.setup.bounded ? 3_600_000 : 0;
    const settings = createConfig(
      urls,
      this.setup,
      host
        ? {
            url: this.link?.url ?? host,
            webUrl: origin,
            tokenFile,
            ticketGraceMs,
            ...(this.setup.waits != null && { startWithinMinutes: this.setup.waits }),
          }
        : undefined,
    );
    const config = path.join(this.home, 'librechat.yaml');
    fs.writeFileSync(config, JSON.stringify(settings, null, 2));
    this.config = parse(fs.readFileSync(config, 'utf8'));
    this.env = {
      ...environment(),
      GOLDEN_HOME: this.home,
      CONFIG_PATH: config,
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
      ...(this.setup.redis && { ...REDIS, REDIS_KEY_PREFIX: this.prefix }),
      ...(this.setup.host && { ...SIGNING, GOLDEN_JOINS: urls.provider }),
      ...(urls.code && {
        LIBRECHAT_CODE_BASEURL: urls.code,
        LIBRECHAT_CODE_API_KEY: 'golden-code-key',
      }),
      ...(urls.machine && {
        LIBRECHAT_CODE_BASEURL: urls.machine,
        GOLDEN_MACHINE_TOKEN: 'golden-machine-token'.repeat(2),
      }),
      ...(this.setup.stored && { CODEAPI_JWT_ENABLED: 'true', CODEAPI_JWT_PRIVATE_KEY: CODE_KEY }),
      ...(urls.search && { RAG_API_URL: urls.search }),
      ...(this.setup.search === 'whole' && { RAG_USE_FULL_CONTEXT: 'true' }),
      ...(urls.service && { NODE_EXTRA_CA_CERTS: urls.service.ca }),
      ...(urls.identity && {
        NODE_EXTRA_CA_CERTS: urls.identity.ca,
        ALLOW_SOCIAL_LOGIN: 'true',
        ALLOW_SOCIAL_REGISTRATION: 'true',
        OPENID_ISSUER: urls.identity.issuer,
        OPENID_CLIENT_ID: CLIENT.id,
        OPENID_CLIENT_SECRET: CLIENT.secret,
        OPENID_SESSION_SECRET: SECRETS.JWT_REFRESH_SECRET,
        OPENID_SCOPE: 'openid profile email',
        OPENID_REUSE_TOKENS: 'true',
        OPENID_CALLBACK_URL: '/oauth/openid/callback',
      }),
      ...(this.setup.shown && { GOLDEN_CLIENT: 'true' }),
      ...(this.setup.queryMs && { E2E_LATENCY_MONGO_DELAY_MS: String(this.setup.queryMs) }),
      ...(this.setup.drainMs && { GOLDEN_DRAIN_MS: String(this.setup.drainMs) }),
      ...(this.setup.holds && { GOLDEN_HOLDS: 'true' }),
      ...(this.setup.forgets && { GOLDEN_FORGETS: 'true' }),
      ...(this.setup.limited && {
        AGENT_RUN_KEY_MAX: '20',
        AGENT_RUN_CONCURRENT_MAX: '1',
        OPENAI_MODERATION: 'true',
        OPENAI_MODERATION_API_KEY: 'golden-provider-key',
        OPENAI_MODERATION_REVERSE_PROXY: `${urls.provider}/moderations`,
      }),
      ...(this.setup.banned && { BAN_VIOLATIONS: 'true', BAN_INTERVAL: '2' }),
      ...(this.setup.messages && {
        LIMIT_MESSAGE_USER: 'true',
        MESSAGE_USER_MAX: String(this.setup.messages),
      }),
      ...(this.setup.rare && { USER_PRINCIPALS_CACHE_TTL_MS: '0' }),
      ...(this.setup.counted && COUNTED.env),
      ...(this.setup.slack && { CHANNEL_SERVICE_TOKEN: CHANNEL_TOKEN }),
      ...(this.setup.discord && { DISCORD_SERVICE_TOKEN: DISCORD_TOKEN }),
      ...(this.setup.programs && SPLIT),
      ...service,
      ...(this.setup.plugins && {
        DEPLOYMENT_PLUGIN_HOOKS: 'true',
        DEPLOYMENT_PLUGINS_DIR: path.join(
          import.meta.dirname,
          this.setup.plugins === 'portable' ? 'portable' : 'plugins',
        ),
        DEPLOYMENT_PLUGIN_DATA_DIR: this.pluginData,
      }),
    };
    this.boot = this.setup.root
      ? path.join(path.resolve(this.setup.root), 'e2e', 'golden', 'boot.cjs')
      : path.join(import.meta.dirname, 'boot.cjs');
    this.child = this.run(this.env);
    if (!(await this.bound(this.child, this.origin, 'Server listening at'))) return false;
    if (!host || (await this.launchHost())) return true;
    await end(this.child);
    return false;
  }

  /** Starts the process that executes API runs, at the address the server knows. */
  private async launchHost(outdated = false, extra: NodeJS.ProcessEnv = {}): Promise<boolean> {
    if (!this.limited) await this.createLogin();
    const { port } = new URL(this.host);
    const shared = Object.entries(this.env).filter(([name]) => !signsIn(name));
    const own = { ...LOGIN, PORT: port, GOLDEN_ENTRY: 'agent-host' };
    this.hostEnv = { ...Object.fromEntries(shared), ...own };
    Object.assign(this.hostEnv, this.limited && { MONGO_URI: this.limited });
    if (outdated) this.hostEnv.GOLDEN_OUTDATED = 'true';
    Object.assign(this.hostEnv, extra);
    this.runner = this.run(this.hostEnv);
    return this.bound(this.runner, this.host, 'Agent host listening on port');
  }

  /**
   * Starts it again after `killHost`. The server knows its address, so the port has to be free.
   * `outdated`: as one of another release, which does not know the version of the hand-overs.
   * `extra`: settings that differ from those of the web process.
   */
  async startHost(outdated = false, extra?: NodeJS.ProcessEnv): Promise<void> {
    this.restarted = fs.statSync(this.log).size;
    if (!(await this.launchHost(outdated, extra)))
      throw new Error(`Its port was taken:\n${this.tail()}`);
  }

  /** With `plugins`: where their programs may write. */
  get pluginData(): string {
    return path.join(this.home, 'plugin-data');
  }

  /** The process that serves the app, and the one that executes runs where there is one. */
  get pids(): { web?: number; host?: number; service?: number } {
    return { web: this.child?.pid, host: this.runner?.pid, service: this.service?.pid };
  }

  /** Ends the process that runs programs as a crash does. */
  killService(): Promise<void> {
    return crash(this.service);
  }

  /** Starts it where it does not run, again at its address, and says where the others find it. */
  async startService(): Promise<NodeJS.ProcessEnv> {
    const folder = path.join(this.home, 'service');
    const tokenFile = path.join(folder, 'token');
    this.serviceUrl ||= `http://127.0.0.1:${await freePort()}`;
    const found = { MCP_PROGRAMS_URL: this.serviceUrl, MCP_PROGRAMS_TOKEN_FILE: tokenFile };
    if (this.service && this.service.exitCode == null && this.service.signalCode == null) {
      return found;
    }
    fs.mkdirSync(folder, { recursive: true });
    const { host } = new URL(this.serviceUrl);
    const env = {
      ...environment(),
      MCP_PROGRAMS_TOKEN_FILE: tokenFile,
      MCP_PROGRAMS_VERIFIER_FILE: path.join(folder, 'verifier'),
      MCP_PROGRAMS_FOLDER: path.join(folder, 'programs'),
      MCP_PROGRAMS_LISTEN: host,
    };
    const root = this.setup.root ?? path.join(import.meta.dirname, '..', '..');
    const file = path.join(root, 'packages', 'api', 'dist', 'program-service.cjs');
    const made = spawnSync(process.execPath, [file, 'provision'], { env, encoding: 'utf8' });
    if (made.status !== 0) throw new Error(`No token was made: ${made.stderr}`);
    const log = fs.openSync(this.log, 'a');
    this.service = spawn(process.execPath, [file], { env, stdio: ['ignore', log, log] });
    fs.closeSync(log);
    if (await this.bound(this.service, this.serviceUrl, host)) return found;
    throw new Error(`Its port was taken:\n${this.tail()}`);
  }

  /** Ends the process that serves the app as a crash does. The other one goes on. */
  killWeb(): Promise<void> {
    return crash(this.child);
  }

  /** Ends it as a crash does, with no time to finish anything. */
  killHost(): Promise<void> {
    return crash(this.runner);
  }

  /** Shuts down the process that executes runs, as a deployment does. It is not started again. */
  shutDown(): Promise<void> {
    return end(this.runner ?? this.child);
  }

  /** With `holds`: from now on no run of this server gets to its start. */
  hold(): void {
    fs.writeFileSync(path.join(this.home, 'hold'), '');
  }

  /** How many runs wait there. */
  get held(): number {
    return fs.statSync(path.join(this.home, 'hold')).size;
  }

  /** Has the process that serves the app stand still during `work`, so that it takes no run. */
  async freeze(work: () => Promise<void>): Promise<void> {
    this.child?.kill('SIGSTOP');
    try {
      await work();
    } finally {
      this.child?.kill('SIGCONT');
    }
  }

  /** Ends every process of this server as a crash does. */
  async kill(): Promise<void> {
    await Promise.all([this.child, this.runner, this.service].map(crash));
  }

  private run(env: NodeJS.ProcessEnv): ChildProcess {
    const log = fs.openSync(this.log, 'a');
    const child = spawn(process.execPath, [this.boot], {
      /* Away from the repository, where a developer's `.env` would be read. */
      cwd: this.home,
      stdio: ['ignore', log, log],
      env,
    });
    fs.closeSync(log);
    return child;
  }

  /** Waits until `child` serves `origin`. False when another process holds its port. */
  private async bound(child: ChildProcess, origin: string, says: string): Promise<boolean> {
    const deadline = Date.now() + STARTUP_MS;
    const { host, port } = new URL(origin);
    /* Whatever holds the port can answer `/readyz` too, so the process has to say it has it. */
    while (!(this.printed(says, port) && (await ready(origin)))) {
      if (child.exitCode != null) {
        if (this.printed('EADDRINUSE', host)) return false;
        throw new Error(`Server exited early (code ${child.exitCode}):\n${this.tail()}`);
      }
      if (Date.now() > deadline) throw new Error(`Server did not start:\n${this.tail()}`);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return true;
  }

  private async createDatabase(): Promise<string> {
    const auth = this.setup.host && {
      auth: { enable: true, customRootName: 'root', customRootPwd: 'root' },
    };
    const database = await startDatabase<MongoMemoryServer | MongoMemoryReplSet>(async () => {
      const dbPath = await createFolder();
      return this.setup.replicated
        ? MongoMemoryReplSet.create({
            replSet: { count: 1, ip: '127.0.0.1', ...auth },
            instanceOpts: [{ dbPath, launchTimeout: MONGO_MS }],
          })
        : MongoMemoryServer.create({
            instance: { dbPath, ip: '127.0.0.1', launchTimeout: MONGO_MS },
            ...auth,
          });
    });
    this.database = database;
    const uri = database.getUri('golden');
    return auth ? as('root', uri) : uri;
  }

  /** Creates the login of the process that executes runs, with the rights the app lists for it. */
  private async createLogin(): Promise<void> {
    const file = path.join(this.home, 'rights.json');
    /* A checkout from before there was a list runs with the login of the app. */
    if (this.setup.root && !fs.existsSync(file)) return;
    const privileges = parse(fs.readFileSync(file, 'utf8'));
    const client = await MongoClient.connect(this.mongo);
    try {
      const admin = client.db('admin');
      await admin.command({ createRole: 'run', privileges, roles: [] });
      await admin.command({ createUser: 'run', pwd: 'run', roles: ['run'] });
    } finally {
      await client.close();
    }
    this.limited = as('run', this.mongo);
  }

  /** Everything the server printed. */
  get log(): string {
    return path.join(this.home, 'server.log');
  }

  /** The file with the token of the process that executes API runs. */
  private get tokenFile(): string {
    return path.join(this.home, 'host-token');
  }

  /** Whether one printed line has both. */
  private printed(text: string, address: string): boolean {
    const lines = fs.readFileSync(this.log, 'utf8').split('\n');
    return lines.some((line) => line.includes(text) && line.includes(address));
  }

  /** Waits until `text` is printed after the last `startHost`. */
  async said(text: string): Promise<void> {
    const deadline = Date.now() + STARTUP_MS;
    while (!fs.readFileSync(this.log).subarray(this.restarted).includes(text)) {
      if (Date.now() > deadline) throw new Error(`Never said "${text}":\n${this.tail()}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  tail(lines = 60): string {
    return fs.readFileSync(this.log, 'utf8').split('\n').slice(-lines).join('\n');
  }

  /** What a handed-over run looked for on its request and did not find (`reads.cjs`). */
  private checkRequest(): void {
    const file = path.join(this.home, 'missing');
    if (!fs.existsSync(file)) return;
    const missing = new Set(fs.readFileSync(file, 'utf8').trim().split('\n'));
    assert.deepEqual(
      [...missing].filter((line) => !UNSET.has(line)),
      [],
      'a handed-over run reads something from its request that is not handed over',
    );
  }

  /**
   * What MongoDB refused the process that executes runs (`refusals.cjs`). It asks once whether it
   * may read `users`, which it may not, and reads its view of them from then on.
   */
  private checkRights(): void {
    const file = path.join(this.home, 'refused');
    if (!fs.existsSync(file)) return;
    const refused = fs.readFileSync(file, 'utf8').trim().split('\n');
    assert.deepEqual(
      [...new Set(refused)],
      ['count users'],
      'a run needs a right that `rights.ts` does not list',
    );
  }

  async stop(): Promise<void> {
    await Promise.all([this.runner, this.child, this.service].map(end));
    await this.link?.stop();
    if (this.database) await stopMongo(this.database);
    if (this.host) {
      this.checkRequest();
      this.checkRights();
    }
    if (process.env.GOLDEN_KEEP === 'true') {
      console.log(`Kept ${this.home}`);
      return;
    }
    fs.rmSync(this.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

/** The address of the database for one login. */
function as(login: string, uri: string): string {
  const url = new URL(uri);
  url.username = login;
  url.password = login;
  url.searchParams.set('authSource', 'admin');
  return url.href;
}

async function crash(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode != null || child.signalCode != null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGKILL');
  await exited;
}

async function end(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode != null || child.signalCode != null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGTERM');
  const force = setTimeout(() => child.kill('SIGKILL'), 10_000);
  await exited;
  clearTimeout(force);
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
