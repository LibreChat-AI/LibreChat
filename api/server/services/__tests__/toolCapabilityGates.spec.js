const fs = require('fs');
const path = require('path');

/**
 * `FILE_SEARCH` and `RUN_CODE` are enforced by pairing each read of the matching
 * `AgentCapabilities` entry with the role grant from `resolveToolRoleGrants`.
 * The capability is the deployment switch; the grant is the per-role half. A
 * read that gets one without the other is a hole — which is how every gap in
 * this area has been found: a boundary nobody knew existed.
 *
 * So the boundary list is pinned here. Adding a read of either capability fails
 * this test until it is classified below, which is the point: the classification
 * is the review, and it cannot be skipped by not knowing the site exists.
 */

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const SEARCH_ROOTS = ['api/app', 'api/server', 'packages/api/src', 'packages/data-provider/src'];
const CAPABILITY_PATTERN =
  /AgentCapabilities\.(execute_code|file_search)\b|EToolResources\.code_interpreter\b/;

/**
 * Every file holding at least one read, with the count and why each is sound.
 * Counts rather than line numbers so ordinary edits above a gate don't churn it.
 */
const CLASSIFIED = {
  // -- Gates: capability AND grant --------------------------------------------
  /** 6 gates + 2 map entries + 2 warning-list entries. */
  'api/server/services/ToolService.js': 10,
  /** The code route of a tool batch, paired with `PermissionTypes.RUN_CODE` via
   *  `checkToolRolePermission`. */
  'packages/api/src/agents/files/route.ts': 1,
  /** `codeEnvAvailable` and `fileSearchAvailable` for web chat, the OpenAI-compatible
   *  and the Responses routes, both paired after the startup batch from the one
   *  grant read that batch joins. */
  'packages/api/src/agents/prepare.ts': 2,
  /** What a direct chat with files is offered while nobody chose. `find` reads no file before
   *  `resolveToolRoleGrants` allows it, and `settle` takes `fileSearchAvailable`. The startup
   *  config carries the capability alone; the page pairs it with the role in
   *  `useSearchableFiles`. */
  'packages/api/src/agents/chat/search.ts': 1,
  /** `codeEnvAvailable` for the memory-agent initializer. */
  'api/server/controllers/agents/client.js': 1,
  /** Upload processing: code-environment and file-search branches paired with
   *  the role grants resolved by `resolveAgentUploadRouting`. */
  'api/server/services/Files/process.js': 2,
  /** Upload routing: consumer-capability map entries and the spreadsheet
   *  Code Interpreter gate, all paired with `resolveToolRoleGrants`. */
  'packages/api/src/files/upload/code.ts': 3,
  /** Agent-management upload purposes. */
  'api/server/routes/agents/management.js': 2,
  /** Two gates for the project file corpus (`addProjectFilesToFileSearch` and
   *  `canUseProjectFileSearch`), each paired with the `fileSearchAvailable`
   *  grant resolved by the caller, plus two `recordCapabilityToolNames`
   *  bookkeeping reads that describe what was built. */
  'packages/api/src/agents/initialize.ts': 4,
  /** MCP binary file-transfer gate in `resolveMCPFileTransferContext`, paired
   *  with `PermissionTypes.RUN_CODE` via `checkToolRolePermission` / `checkRunCodePermission`. */
  'packages/api/src/mcp/fileTransfer.ts': 1,
  /** Copying workspace files into an artifact, paired with `PermissionTypes.RUN_CODE`
   *  via `isAllowed` when the tool is about to run. */
  'packages/api/src/exhibit/tools/register.ts': 1,

  // -- Not gates ---------------------------------------------------------------
  /** Historical-name prediction only: a marker entry and expansion controlled by
   *  `codeExecutionAvailable`. This helper neither loads nor executes tools. */
  'packages/api/src/agents/tools.ts': 2,
  /** The upload-resource map entry. */
  'packages/api/src/tools/rolePermissions.ts': 1,
  /** Default capability list shipped in config. */
  'packages/data-provider/src/config.ts': 2,
  /** Config normalization only: strips stale `tool_options` when the capability
   *  is off. Execution is gated by the loaders, so this needs no grant. */
  'packages/api/src/agents/creates.ts': 1,
  /** The admin's setup command: a name it writes to `capabilities` in librechat.yaml. */
  'packages/api/src/code/operator/plan.ts': 1,
};

/** @returns {string[]} repo-relative files under `dir`, excluding tests. */
function walk(dir) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  return entries.flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return entry.name === 'node_modules' || entry.name === 'dist' ? [] : walk(full);
    }
    if (!/\.(js|ts)$/.test(entry.name) || /\.(test|spec)\.[jt]s$/.test(entry.name)) {
      return [];
    }
    return [full];
  });
}

function collectReads() {
  const found = {};
  for (const root of SEARCH_ROOTS) {
    for (const file of walk(path.join(REPO_ROOT, root))) {
      const matches = fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .filter((line) => CAPABILITY_PATTERN.test(line));
      if (matches.length > 0) {
        found[path.relative(REPO_ROOT, file).split(path.sep).join('/')] = matches.length;
      }
    }
  }
  return found;
}

describe('FILE_SEARCH / RUN_CODE capability reads are all classified', () => {
  const found = collectReads();

  it('has no unclassified file reading a role-gated capability', () => {
    const unclassified = Object.keys(found)
      .filter((file) => CLASSIFIED[file] == null)
      .sort();

    expect({
      unclassified,
      hint: 'A new read of AgentCapabilities.execute_code / file_search or EToolResources.code_interpreter. Pair it with resolveToolRoleGrants, then record it in CLASSIFIED with why it is sound.',
    }).toEqual({ unclassified: [], hint: expect.any(String) });
  });

  it('has no classified file whose read count drifted', () => {
    const drifted = Object.entries(CLASSIFIED)
      .filter(([file, expected]) => (found[file] ?? 0) !== expected)
      .map(([file, expected]) => `${file}: expected ${expected}, found ${found[file] ?? 0}`)
      .sort();

    expect({
      drifted,
      hint: 'A capability read was added or removed. If added, pair it with the grant before updating the count.',
    }).toEqual({ drifted: [], hint: expect.any(String) });
  });
});
