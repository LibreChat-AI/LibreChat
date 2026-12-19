/**
 * Type-checks a TypeScript project with `bun check` when the installed Bun provides it, and
 * with the repository's `tsc` otherwise, so Bun stays optional locally while CI runs the same
 * checker. Both pass on every workspace config; `bun check` applies TypeScript 7 semantics.
 *
 * Usage: node scripts/typecheck.mts [-p <tsconfig>]
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

export interface TypecheckCommand {
  checker: 'bun' | 'tsc';
  command: string;
  /** Arguments before `-p <project>`. */
  args: string[];
}

/** The TypeScript 7 compiler; `typescript` itself is the TypeScript 6 API that tooling imports. */
const COMPILER = '@typescript/native';

const BUN_VERSION_FILE = resolve(dirname(fileURLToPath(import.meta.url)), '..', '.bun-version');

/** A V8 abort, such as running out of heap: `FATAL ERROR: Reached heap limit ...`. */
const FATAL = /^FATAL ERROR: .+$/m;
/** The first line of an uncaught exception, as Node prints it above the stack. */
const EXCEPTION = /^(?:[A-Z]\w*)?Error(?: \[\w+\])?: .+$/m;
const FRAME = /^ {4}at \S/m;
const DIAGNOSTIC = /\berror TS\d+:/;

let bunCheck: boolean | undefined;

/** Probes the subcommand rather than the binary: older Bun releases have no `check`. */
function hasBunCheck(): boolean {
  bunCheck ??= spawnSync('bun', ['check', '--help'], { stdio: 'ignore' }).status === 0;
  return bunCheck;
}

/** The Bun release CI pins, or null when `.bun-version` cannot be read. */
function pinnedBun(): string | null {
  try {
    return readFileSync(BUN_VERSION_FILE, 'utf8').trim() || null;
  } catch {
    return null;
  }
}

/** Resolves the checker to run, or null when neither Bun nor `typescript` is available. */
export function resolveTypecheck(root: string): TypecheckCommand | null {
  if (hasBunCheck()) {
    return { checker: 'bun', command: 'bun', args: ['check'] };
  }
  try {
    // TypeScript 7 is installed as `@typescript/native`, and its exports map omits `bin/tsc`.
    const pkg = createRequire(import.meta.url).resolve(`${COMPILER}/package.json`, {
      paths: [root],
    });
    const tsc = join(dirname(pkg), 'bin', 'tsc');
    return { checker: 'tsc', command: process.execPath, args: [tsc, '--noEmit'] };
  } catch {
    return null;
  }
}

/**
 * The line saying how `tsc` crashed, or null when its output is an ordinary result. A crash
 * prints an uncaught exception with its stack, or a V8 fatal error, and no `error TS` lines:
 * the project was never checked, and nothing in the output says what to fix.
 */
export function findCrash(output: string): string | null {
  if (DIAGNOSTIC.test(output)) return null;
  const fatal = output.match(FATAL);
  if (fatal) return fatal[0];
  const exception = output.match(EXCEPTION);
  return exception && FRAME.test(output) ? exception[0] : null;
}

/** What a contributor should do when `tsc` crashed on a project `bun check` handles. */
export function crashMessage(crash: string): string {
  const version = pinnedBun();
  const install = version
    ? `Install Bun ${version} (pinned in .bun-version): curl -fsSL https://bun.sh/install | bash -s "bun-v${version}"`
    : 'Install the Bun release pinned in .bun-version.';
  return [
    `typecheck: the TypeScript compiler crashed (${crash.trim()}), so this project was not checked.`,
    'CI type-checks with `bun check`, which the installed Bun does not provide, so this is not a',
    `type error in your change. ${install}`,
    'Then make sure `bun --version` prints that release and re-run.',
  ].join('\n');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const typecheck = resolveTypecheck(process.cwd());
  if (!typecheck) {
    console.error('typecheck: neither `bun check` nor typescript is available; run npm ci');
    process.exit(1);
  }
  const args = [...typecheck.args, ...process.argv.slice(2)];
  if (typecheck.checker === 'bun') {
    const result = spawnSync(typecheck.command, args, { stdio: 'inherit' });
    process.exit(result.status ?? 1);
  }

  const version = pinnedBun() ?? 'the pinned release';
  console.error(
    `typecheck: \`bun check\` is unavailable, falling back to tsc; install Bun ${version} for faster checks`,
  );
  // tsc prints diagnostics on stdout and a crash on stderr, which is relayed after the run.
  const result = spawnSync(typecheck.command, args, {
    stdio: ['inherit', 'inherit', 'pipe'],
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const stderr = result.stderr ?? '';
  process.stderr.write(stderr);
  const crash = result.status === 0 ? null : findCrash(stderr);
  if (crash) console.error(`\n${crashMessage(crash)}`);
  process.exit(result.status ?? 1);
}
