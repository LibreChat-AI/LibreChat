import fs from 'fs';
import path from 'path';
import ts from 'typescript';

// Tooling specs share package builds and scratch trees.
const tooling = /['"]((node:)?child_process|([^'"\n]*\/)?lint\.helpers)['"]/;
// These helpers rewrite the server's base config or access process-wide fake server state.
const runtime = /\bsetRuntime(Filters|MessageFilterPii|AssistantProtection|Events)\b/;
const harness =
  /\b(getCodeExecs|getRagQueries|getCodeProvisionedUploads|getRagEmbedded|resetProvisioning)\b/;
// A role or group override and a fake server's behavior and logs affect every worker.
const endpoint =
  /\/api\/admin\/config\/(role|group)\/|\/__(e2e|debug)\/|\/__(requests|reset|sample|hooks)\b/;
// The management fixture uses one fixed port, user and tenant.
const management = /\bstartManagementOidc\b/;

const candidates = [tooling, runtime, harness, endpoint, management];

function isEndpoint(node: ts.Expression, paths: ReadonlySet<string>): boolean {
  if (ts.isIdentifier(node)) {
    return paths.has(node.text);
  }
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) {
    return isEndpoint(node.expression, paths);
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return isEndpoint(node.left, paths) || isEndpoint(node.right, paths);
  }
  if (ts.isConditionalExpression(node)) {
    return isEndpoint(node.whenTrue, paths) || isEndpoint(node.whenFalse, paths);
  }
  if (ts.isTemplateExpression(node)) {
    return (
      endpoint.test(node.head.text) ||
      node.templateSpans.some((span) => endpoint.test(span.literal.text))
    );
  }
  return ts.isStringLiteralLike(node) && endpoint.test(node.text);
}

function usesSharedState(file: string, source: string): boolean {
  // Most specs contain no candidates. Only parse the ones that might be serial.
  if (!candidates.some((rule) => rule.test(source))) {
    return false;
  }
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);

  function visit(node: ts.Node, paths: Set<string>): true | undefined {
    if (ts.isTypeNode(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) {
      return;
    }
    if (ts.isImportDeclaration(node)) {
      if (node.importClause?.isTypeOnly) {
        return;
      }
      if (tooling.test(node.moduleSpecifier.getText(tree))) {
        return true;
      }
    }
    if (ts.isImportSpecifier(node) && node.isTypeOnly) {
      return;
    }
    if (ts.isIdentifier(node) && (runtime.test(node.text) || harness.test(node.text))) {
      return true;
    }
    // Keep URL aliases local to the test that declares them.
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      if (node.initializer && isEndpoint(node.initializer, paths)) {
        paths.add(node.name.text);
      } else {
        paths.delete(node.name.text);
      }
    }
    if (ts.isCallExpression(node)) {
      const name = ts.isPropertyAccessExpression(node.expression)
        ? node.expression.name
        : node.expression;
      if (ts.isIdentifier(name) && management.test(name.text)) {
        return true;
      }
      const [url] = node.arguments;
      if (
        url &&
        ts.isIdentifier(name) &&
        /^(get|head|post|put|patch|delete|fetch)$/.test(name.text) &&
        isEndpoint(url, paths)
      ) {
        return true;
      }
    }
    const scope = ts.isBlock(node) ? new Set(paths) : paths;
    return ts.forEachChild(node, (child) => visit(child, scope));
  }
  return visit(tree, new Set()) === true;
}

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
    return usesSharedState(file, source);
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
