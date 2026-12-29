import fs from 'fs';
import path from 'path';

/**
 * What makes a spec file unsafe to run while another worker runs a different one. Each worker
 * signs in as its own user (`e2e/setup/user.ts`), so a spec that only touches its user's data,
 * a tenant of its own or a throwaway account runs beside any other. These do not:
 */
const RULES: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  {
    pattern: /from '(node:)?child_process'|lint\.helpers'/,
    reason:
      'spawns tooling (ESLint, tsc, Jest, package builds, CLIs, nested Playwright) that shares ' +
      '`packages/*/dist` and scratch trees with other tooling specs, and competes with a browser ' +
      "worker for the runner's CPUs",
  },
  {
    pattern: /\bsetRuntime(Filters|MessageFilterPii|AssistantProtection|Events)\b/,
    reason: "rewrites the server's base config and reloads it for every user",
  },
  {
    pattern: /\/api\/admin\/config\/(role|group)\//,
    reason: 'overrides config for a whole role or group, which other workers belong to',
  },
  {
    pattern:
      /\/__(e2e|debug)\/|\/__(requests|reset|sample|hooks)\b|\b(getCodeExecs|getRagQueries|getCodeProvisionedUploads|getRagEmbedded|resetProvisioning)\b/,
    reason:
      "sets, resets or reads a fake harness server's process-wide state (label, code, RAG, " +
      'git host, Flux, MCP app): its behavior and request logs serve every worker',
  },
  {
    pattern: /\bstartManagementOidc\(\)/,
    reason:
      'starts the management OIDC fixture (`e2e/setup/agent-management.ts`) on its one fixed ' +
      'port and acts as its one user and tenant, which the other management specs create, ' +
      'read and delete',
  },
];

/**
 * Specs that are unsafe or timing-sensitive alongside another Chromium worker even though they
 * do not match a source-level rule above. Paths are relative to `testDir` with POSIX separators.
 */
const SERIAL_SPECS: Readonly<Record<string, string>> = {
  'scenarios/projects-permissions.spec.ts':
    'mutates role permissions via the shared admin account in MongoDB',
  'scenarios/credential-encryption.spec.ts':
    'toggles credential writeFormat config and queries MongoDB directly alongside MCP startup',
  'scenarios/icon-motion.spec.ts':
    'asserts frame-level SVG/CSS animation playback and MutationObserver timing sensitive to dual-Chromium CPU load',
  'scenarios/pinned-drag-rules.spec.ts':
    'exercises pointer drag-and-drop timing sensitive to dual-Chromium CPU load',
  'scenarios/principal-type-labels.spec.ts':
    'searches shared user names ("Test User B") that collide with worker 1 account ("Test User B W1") under multiple workers',
};

function walk(dir: string, files: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, files);
    } else if (entry.name.endsWith('.spec.ts')) {
      files.push(full);
    }
  }
  return files;
}

/** The spec files under `testDir` that a rule or explicit entry above marks serial, as absolute paths. */
export function serialSpecs(testDir: string): string[] {
  return walk(testDir).filter((file) => {
    const rel = path.relative(testDir, file).split(path.sep).join('/');
    if (Object.hasOwn(SERIAL_SPECS, rel)) {
      return true;
    }
    const source = fs.readFileSync(file, 'utf8');
    return RULES.some(({ pattern }) => pattern.test(source));
  });
}

/**
 * On Windows, Playwright tests a pattern against the path with backslashes and again with slashes,
 * and either match counts. A pattern for "not one of these files" has to know both spellings.
 */
function alternation(files: string[]): string {
  const escape = (part: string) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return files.map((file) => file.split(path.sep).map(escape).join('[\\\\/]')).join('|');
}

/**
 * The project pair for one browser profile: `<name>` holds every spec that may run beside
 * another, `<name>-serial` the rest, on one worker. Playwright queues the serial project's files
 * after the other project's, but with more than one worker the first serial file can start
 * while the last parallel one finishes, so a run with more workers takes the projects in two
 * invocations: `--project=<name> --workers=N`, then `--project=<name>-serial`.
 *
 * Playwright's own ordering (`dependencies`, `teardown`) would end that overlap in one
 * invocation, but it runs the other project in full whatever `--test-list`, file arguments or
 * `--grep` selected, so every CI shard would run every serial spec.
 *
 * `testIgnore`, not `testMatch`, divides the files, so a derived config's top-level `testMatch`
 * still selects what either project runs.
 *
 * `exclude` (paths relative to `testDir`) leaves files out of both projects: a project's
 * `testIgnore` replaces the config's, so this is where a config drops specs that run elsewhere.
 */
export function serialProjects<T extends { name: string }>(
  project: T,
  testDir: string,
  exclude: readonly string[] = [],
): [T & { testIgnore: RegExp }, T & SerialProject] {
  const skipped = exclude.map((file) => path.join(testDir, file));
  const serial = serialSpecs(testDir).filter((file) => !skipped.includes(file));
  const files = alternation(serial);
  return [
    { ...project, testIgnore: new RegExp(`^(?:${alternation([...serial, ...skipped])})$`) },
    {
      ...project,
      name: `${project.name}-serial`,
      testIgnore: new RegExp(`^(?!(?:${files})$).*$`),
      workers: 1,
      metadata: { serialOf: project.name },
    },
  ];
}

type SerialProject = {
  name: string;
  testIgnore: RegExp;
  workers: number;
  metadata: { serialOf: string };
};
