import { CodeUploadRecoveryError } from '@librechat/data-schemas';
import type { CodeUploadRecoveryOptions, CodeUploadRecoveryResult } from '@librechat/data-schemas';

const OBJECT_ID_HEX = /^[a-f\d]{24}$/i;

export const CODE_UPLOAD_RECOVERY_USAGE: string = [
  'Usage: node config/recover-code-uploads.js [options]',
  '',
  'Inspects and releases File.storageOperations.provisioning claims stuck as "outcome unknown"',
  'after an interrupted Code API or file search upload so deletion, trashing, and account erasure',
  'can proceed.',
  '',
  'Preview (dry-run) is the default. Before running --apply --writers-paused:',
  '  1. Stop all LibreChat writer processes (or drain and restart every writer process before resuming',
  '     service so process-local in-memory ambiguous entries are cleared and no new claims start).',
  '  2. Wait for any in-flight Code API uploads to finish or time out (at least 120s for batch uploads).',
  '  3. Inspect dry-run output first. Verify vector store state before using --include-search.',
  '',
  'Options:',
  '  --dry-run                List stuck files without modifying MongoDB (default).',
  '  --apply                  Release stuck claims (requires --writers-paused).',
  '  --writers-paused         Confirm writer processes are stopped (or drained and will be restarted',
  '                           before resuming service) and external uploads have settled.',
  '  --tenant <id>            Scope to one tenantId (cannot combine with --no-tenant).',
  '  --no-tenant              Scope only to unscoped / single-tenant files (tenantId is null/absent).',
  '  --user <objectId>        Scope to one 24-hex user ObjectId.',
  '  --file-id <id>           Target one specific file_id (eligible regardless of classification).',
  '  --include-unclassified   In bulk --apply, also resolve files without code/search metadata markers',
  '                           (e.g. first-turn deferred Code API uploads interrupted before commit).',
  '  --include-search         In bulk --apply, also resolve files carrying vector/search markers.',
  '  --batch-size <n>         Cursor batch size (1..10000, default 100).',
  '  --limit <n>              Max listed records in output (0..10000, default 500).',
  '  -h, --help               Show this help message.',
  '',
  'All locked files of one account, whatever locked them:',
  '  1. List them:    node config/recover-code-uploads.js --user <objectId>',
  '  2. Release them: node config/recover-code-uploads.js --user <objectId> --apply --writers-paused \\',
  '                     --include-unclassified --include-search',
  'Releasing does not remove vectors. Check the vector store for each file_id first.',
].join('\n');

export interface ParsedCodeUploadRecoveryArgs {
  help: boolean;
  options: CodeUploadRecoveryOptions;
}

export interface CodeUploadRecoveryCliDeps {
  connect: () => Promise<unknown>;
  disconnect: () => Promise<unknown>;
  recover: (options: CodeUploadRecoveryOptions) => Promise<CodeUploadRecoveryResult>;
  write: (message: string) => void;
  writeError: (message: string) => void;
}

function parseIntegerOption(raw: string, name: string, min: number, max: number): number {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid ${name}: expected an integer between ${min} and ${max}`);
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`Invalid ${name}: expected an integer between ${min} and ${max}`);
  }
  return value;
}

export function parseCodeUploadRecoveryArgs(argv: string[]): ParsedCodeUploadRecoveryArgs {
  const seen = new Set<string>();
  let help = false;
  let dryRunFlag = false;
  let applyFlag = false;
  let writersPaused = false;
  let tenantId: string | undefined;
  let noTenant = false;
  let userId: string | undefined;
  let fileId: string | undefined;
  let includeUnclassified = false;
  let includeSearch = false;
  let batchSize: number | undefined;
  let recordLimit: number | undefined;

  const readValue = (
    flag: string,
    inline: string | undefined,
    args: string[],
    index: number,
  ): { value: string; nextIndex: number } => {
    if (seen.has(flag)) {
      throw new Error(`Duplicate option: ${flag}`);
    }
    seen.add(flag);
    if (inline !== undefined) {
      return { value: inline, nextIndex: index };
    }
    if (index + 1 >= args.length) {
      throw new Error(`Missing value for ${flag}`);
    }
    return { value: args[index + 1], nextIndex: index + 1 };
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      help = true;
      continue;
    }
    if (arg === '--dry-run') {
      dryRunFlag = true;
      continue;
    }
    if (arg === '--apply') {
      applyFlag = true;
      continue;
    }
    if (arg === '--writers-paused') {
      writersPaused = true;
      continue;
    }
    if (arg === '--no-tenant') {
      noTenant = true;
      continue;
    }
    if (arg === '--include-unclassified') {
      includeUnclassified = true;
      continue;
    }
    if (arg === '--include-search') {
      includeSearch = true;
      continue;
    }

    const eqIndex = arg.indexOf('=');
    const flag = eqIndex === -1 ? arg : arg.slice(0, eqIndex);
    const inline = eqIndex === -1 ? undefined : arg.slice(eqIndex + 1);

    if (flag === '--tenant') {
      const { value, nextIndex } = readValue(flag, inline, argv, i);
      if (!value.trim()) {
        throw new Error('Invalid --tenant: must be a non-empty tenant id');
      }
      tenantId = value.trim();
      i = nextIndex;
      continue;
    }
    if (flag === '--user') {
      const { value, nextIndex } = readValue(flag, inline, argv, i);
      if (!OBJECT_ID_HEX.test(value)) {
        throw new Error('Invalid --user: must be a 24-character hex ObjectId');
      }
      userId = value;
      i = nextIndex;
      continue;
    }
    if (flag === '--file-id') {
      const { value, nextIndex } = readValue(flag, inline, argv, i);
      if (!value.trim()) {
        throw new Error('Invalid --file-id: must be a non-empty string');
      }
      fileId = value.trim();
      i = nextIndex;
      continue;
    }
    if (flag === '--batch-size') {
      const { value, nextIndex } = readValue(flag, inline, argv, i);
      batchSize = parseIntegerOption(value, '--batch-size', 1, 10_000);
      i = nextIndex;
      continue;
    }
    if (flag === '--limit') {
      const { value, nextIndex } = readValue(flag, inline, argv, i);
      recordLimit = parseIntegerOption(value, '--limit', 0, 10_000);
      i = nextIndex;
      continue;
    }

    throw new Error(`Unknown option: ${arg}`);
  }

  if (help) {
    return { help: true, options: { dryRun: true } };
  }
  if (applyFlag && dryRunFlag) {
    throw new Error('Cannot combine --apply and --dry-run');
  }
  if (applyFlag && !writersPaused) {
    throw new Error('--apply requires --writers-paused');
  }
  if (noTenant && tenantId !== undefined) {
    throw new Error('Cannot combine --tenant and --no-tenant');
  }

  return {
    help: false,
    options: {
      dryRun: !applyFlag,
      writersPaused,
      tenantId: noTenant ? null : tenantId,
      userId,
      fileId,
      includeUnclassified,
      includeSearch,
      batchSize,
      recordLimit,
    },
  };
}

/**
 * Operator entry point for recovering stuck Code API upload provisioning claims.
 * Keeps argument validation, connection teardown, partial-progress reporting, and sanitized
 * process exit codes inside the typed backend boundary.
 */
export async function runCodeUploadRecoveryCommand(
  args: string[],
  deps: CodeUploadRecoveryCliDeps,
): Promise<number> {
  let parsed: ParsedCodeUploadRecoveryArgs;
  try {
    parsed = parseCodeUploadRecoveryArgs(args);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Invalid arguments';
    deps.writeError(`${message}\n\n${CODE_UPLOAD_RECOVERY_USAGE}`);
    return 2;
  }

  if (parsed.help) {
    deps.write(CODE_UPLOAD_RECOVERY_USAGE);
    return 0;
  }

  let connected = false;
  let primaryError: unknown;
  let exitCode = 0;

  try {
    await deps.connect();
    connected = true;

    const result = await deps.recover(parsed.options);
    deps.write(JSON.stringify(result, null, 2));
    if (!parsed.options.dryRun && (result.skippedChanged > 0 || result.skippedMalformed > 0)) {
      exitCode = 2;
    }
  } catch (error) {
    primaryError = error;
    exitCode = 1;
    if (error instanceof CodeUploadRecoveryError) {
      deps.write(
        JSON.stringify(
          {
            error: 'Code upload recovery failed after partial progress',
            partialResult: error.partialResult,
          },
          null,
          2,
        ),
      );
      deps.writeError(
        'Code upload recovery failed mid-run. Confirmed counts are in partialResult; an in-flight update acknowledgement may have been lost. Keep writers paused and re-run dry-run.',
      );
    } else {
      // Never print raw database driver errors that could contain URIs or private document fields.
      deps.writeError(
        'Code upload recovery failed. Check MONGO_URI and database connectivity, keep writers paused, and re-run dry-run.',
      );
    }
  } finally {
    if (connected) {
      try {
        await deps.disconnect();
      } catch {
        if (!primaryError) {
          deps.writeError('Code upload recovery completed, but disconnecting from MongoDB failed.');
          exitCode = 1;
        }
      }
    }
  }

  return exitCode;
}
