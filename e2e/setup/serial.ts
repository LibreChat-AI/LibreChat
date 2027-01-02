import fs from 'fs';
import path from 'path';
import ts from 'typescript';

// Helpers that rewrite the server's base config, reach a fake server's process-wide state, or
// start the management fixture (one fixed port, user and tenant).
const helpers =
  /\b(setRuntime(Filters|MessageFilterPii|AssistantProtection|Events)|getCodeExecs|getRagQueries|getCodeProvisionedUploads|getRagEmbedded|resetProvisioning|startManagementOidc)\b/;
// A role or group override and a fake server's behavior and logs affect every worker.
const endpoint =
  /\/api\/admin\/config\/(role|group)\/|\/__(e2e|debug)\/|\/__(requests|reset|sample|hooks)\b/;
// An address by itself, not one quoted or described in a longer text. It counts wherever the file
// keeps it: a variable, property or argument can carry it to a request.
const address = new RegExp(`^[^\\s'"]*(?:${endpoint.source})`);
// Tooling specs share package builds and scratch trees.
const tooling = /^((node:)?child_process|([^\s'"]*\/)?lint\.helpers)$/;

const candidates = [helpers, endpoint, /child_process|lint\.helpers/];

/** Whether any runtime syntax of a spec matches. Comments and types never do. */
function inCode(source: string, matches: (node: ts.Node) => boolean): boolean {
  const visit = (node: ts.Node): boolean | undefined => {
    if (
      ts.isTypeNode(node) ||
      ts.isInterfaceDeclaration(node) ||
      ts.isTypeAliasDeclaration(node) ||
      (ts.isImportDeclaration(node) && node.importClause?.isTypeOnly) ||
      (ts.isImportSpecifier(node) && node.isTypeOnly)
    ) {
      return;
    }
    return matches(node) || ts.forEachChild(node, visit);
  };
  return visit(ts.createSourceFile('spec.ts', source, ts.ScriptTarget.Latest)) === true;
}

function usesSharedState(source: string): boolean {
  // Most specs contain no candidates. Only parse the ones that might be serial.
  return (
    candidates.some((rule) => rule.test(source)) &&
    inCode(source, (node) => {
      if (ts.isStringLiteral(node) || ts.isTemplateLiteralToken(node)) {
        return address.test(node.text) || tooling.test(node.text);
      }
      return ts.isIdentifier(node) && helpers.test(node.text);
    })
  );
}

/** For `workers.spec.ts`, which holds the serial list to the specs that really use these. */
export const startsManagementOidc = (source: string): boolean =>
  inCode(
    source,
    (node) =>
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'startManagementOidc',
  );

export const importsEventsHelpers = (source: string): boolean =>
  inCode(
    source,
    (node) =>
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      node.moduleSpecifier.text.endsWith('/events.helpers'),
  );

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
    return usesSharedState(source);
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
