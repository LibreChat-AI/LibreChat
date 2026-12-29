import { dirname } from 'node:path';
import { createServer, get } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createProgramService } from './mcp/programs/service';
import { createPlaces } from './mcp/programs/places';

/**
 * The program service: runs the MCP servers that are programs (`type: stdio`) for LibreChat.
 *
 *   node program-service.cjs provision   creates the token once
 *   node program-service.cjs             serves
 *   node program-service.cjs health      says whether it does
 *
 * It is configured by variables alone, because it does not get librechat.yaml.
 */
const HOUR_MS = 60 * 60_000;
const {
  MCP_PROGRAMS_TOKEN_FILE: tokenFile = '/run/mcp-programs-token/token',
  MCP_PROGRAMS_VERIFIER_FILE: verifierFile = '/run/mcp-programs-verifier/verifier',
  MCP_PROGRAMS_LISTEN: address = '/run/mcp-programs/socket',
  MCP_PROGRAMS_FOLDER: root = '/programs',
  MCP_PROGRAMS_KEEP_HOURS: hours,
  MCP_PROGRAMS_GROUP: group,
} = process.env;

const ANY = '0.0.0.0';
/** `port` or `host:port`. Anything else is the path of a socket. */
const [, host = ANY, port] = /^(?:\[?([^/\\\]]+)\]?:)?(\d+)$/.exec(address) ?? [];

const say = (message: string): void => void process.stdout.write(`[program service] ${message}\n`);

const readLines = (file: string): string[] =>
  readFileSync(file, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

/** LibreChat gets the token. The service gets what it hashes to, which only `root` may read. */
function provision(): void {
  if (!existsSync(tokenFile)) {
    writeFileSync(tokenFile, `${randomBytes(32).toString('base64url')}\n`, { mode: 0o444 });
  }
  const verifiers = readLines(tokenFile).map((token) =>
    createHash('sha256').update(token).digest('hex'),
  );
  if (verifiers.length === 0) throw new Error('The token file is empty');
  rmSync(verifierFile, { force: true });
  writeFileSync(verifierFile, `${verifiers.join('\n')}\n`, { mode: 0o400 });
}

function serve(): void {
  const keepMs = Number(hours?.trim() || 24) * HOUR_MS;
  if (!(keepMs >= 0)) throw new Error('MCP_PROGRAMS_KEEP_HOURS is not a number of hours');
  const verifiers = readLines(verifierFile);
  if (verifiers.length === 0 || verifiers.some((line) => !/^[0-9a-f]{64}$/.test(line))) {
    throw new Error('MCP_PROGRAMS_VERIFIER_FILE holds no SHA-256');
  }
  if (group?.trim() && !/^\d+$/.test(group.trim())) {
    throw new Error('MCP_PROGRAMS_GROUP is not the number of a group');
  }
  const groups = group?.trim() ? [Number(group)] : [];
  const separate = process.getuid?.() === 0;
  const places = createPlaces({ root, separate, keepMs });
  const { app, stop } = createProgramService({ verifiers, places, groups, warn: say });
  const server = createServer(app);

  const clean = (): void =>
    void places.clean().catch((error: Error) => say(`Old folders were not deleted: ${error.name}`));
  clean();
  setInterval(clean, HOUR_MS).unref();

  const started = (): void => {
    const users = separate
      ? 'each has a user of its own'
      : 'all of them run as the user of this service and can read each other, because it was not started as root';
    say(`Runs MCP programs at ${address}; ${users}.`);
  };
  if (port) {
    server.listen(Number(port), host, started);
  } else {
    mkdirSync(dirname(address), { recursive: true });
    rmSync(address, { force: true });
    server.listen(address, () => {
      /** LibreChat runs as another user. What it needs besides is the token. */
      chmodSync(address, 0o666);
      started();
    });
  }

  const end = (): void => {
    server.close();
    void stop().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.once('SIGTERM', end);
  process.once('SIGINT', end);
}

function checkHealth(): void {
  const target = port
    ? { host: host === ANY ? '127.0.0.1' : host, port: Number(port) }
    : { socketPath: address };
  get({ ...target, path: '/readyz' }, ({ statusCode }) =>
    process.exit(statusCode === 200 ? 0 : 1),
  ).once('error', () => process.exit(1));
}

const modes: Record<string, () => void> = { provision, serve, health: checkHealth };
const mode = modes[process.argv[2] ?? 'serve'];
if (!mode) throw new Error('Say what to do: provision, serve or health');
mode();
