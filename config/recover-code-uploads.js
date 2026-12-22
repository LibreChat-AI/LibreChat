require('dotenv').config();
process.env.MONGO_AUTO_INDEX = 'false';
process.env.MONGO_AUTO_CREATE = 'false';
const mongoose = require('mongoose');
const { CodeUploadRecoveryError, recoverStuckCodeUploads } = require('@librechat/data-schemas');

const OBJECT_ID_HEX = /^[a-f\d]{24}$/i;

const USAGE = [
  'Usage: node config/recover-code-uploads.js [options]',
  '',
  'Inspects and releases File.storageOperations.provisioning claims stuck as "outcome unknown"',
  'after an interrupted Code API upload so deletion, trashing, and account erasure can proceed.',
  '',
  'Preview (dry-run) is the default. Before running --apply --writers-paused:',
  '  1. Stop or drain all LibreChat writers (clears in-memory ambiguous entries and stops new claims).',
  '  2. Wait for any in-flight Code API uploads to finish or time out (at least 120s for batch uploads).',
  '  3. Inspect dry-run output first. Verify vector store state before using --include-search.',
  '',
  'Options:',
  '  --dry-run                List stuck files without modifying MongoDB (default).',
  '  --apply                  Release stuck claims (requires --writers-paused).',
  '  --writers-paused         Confirm writers are stopped/drained and external uploads have settled.',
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
].join('\n');

function parseIntegerOption(raw, name, min, max) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    throw new Error(`Invalid ${name}: expected an integer between ${min} and ${max}`);
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`Invalid ${name}: expected an integer between ${min} and ${max}`);
  }
  return value;
}

function parseArgs(argv) {
  const seen = new Set();
  const parsed = {
    help: false,
    dryRun: false,
    apply: false,
    writersPaused: false,
    tenantId: undefined,
    noTenant: false,
    userId: undefined,
    fileId: undefined,
    includeUnclassified: false,
    includeSearch: false,
    batchSize: undefined,
    recordLimit: undefined,
  };

  const readValue = (flag, inline, args, index) => {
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
      parsed.help = true;
      continue;
    }
    if (arg === '--dry-run') {
      parsed.dryRun = true;
      continue;
    }
    if (arg === '--apply') {
      parsed.apply = true;
      continue;
    }
    if (arg === '--writers-paused') {
      parsed.writersPaused = true;
      continue;
    }
    if (arg === '--no-tenant') {
      parsed.noTenant = true;
      continue;
    }
    if (arg === '--include-unclassified') {
      parsed.includeUnclassified = true;
      continue;
    }
    if (arg === '--include-search') {
      parsed.includeSearch = true;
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
      parsed.tenantId = value.trim();
      i = nextIndex;
      continue;
    }
    if (flag === '--user') {
      const { value, nextIndex } = readValue(flag, inline, argv, i);
      if (!OBJECT_ID_HEX.test(value)) {
        throw new Error('Invalid --user: must be a 24-character hex ObjectId');
      }
      parsed.userId = value;
      i = nextIndex;
      continue;
    }
    if (flag === '--file-id') {
      const { value, nextIndex } = readValue(flag, inline, argv, i);
      if (!value.trim()) {
        throw new Error('Invalid --file-id: must be a non-empty string');
      }
      parsed.fileId = value.trim();
      i = nextIndex;
      continue;
    }
    if (flag === '--batch-size') {
      const { value, nextIndex } = readValue(flag, inline, argv, i);
      parsed.batchSize = parseIntegerOption(value, '--batch-size', 1, 10_000);
      i = nextIndex;
      continue;
    }
    if (flag === '--limit') {
      const { value, nextIndex } = readValue(flag, inline, argv, i);
      parsed.recordLimit = parseIntegerOption(value, '--limit', 0, 10_000);
      i = nextIndex;
      continue;
    }

    throw new Error(`Unknown option: ${arg}`);
  }

  if (parsed.help) {
    return parsed;
  }
  if (parsed.apply && parsed.dryRun) {
    throw new Error('Cannot combine --apply and --dry-run');
  }
  if (parsed.apply && !parsed.writersPaused) {
    throw new Error('--apply requires --writers-paused');
  }
  if (parsed.noTenant && parsed.tenantId !== undefined) {
    throw new Error('Cannot combine --tenant and --no-tenant');
  }

  return parsed;
}

(async () => {
  let parsed;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`${error.message}\n\n${USAGE}`);
    process.exitCode = 2;
    return;
  }

  if (parsed.help) {
    console.log(USAGE);
    return;
  }

  let connected = false;
  let primaryError;
  try {
    if (!process.env.MONGO_URI) {
      throw new Error('MONGO_URI is required');
    }
    // Maintenance owns one primary connection; do not import application bootstrapping or seeders.
    await mongoose.connect(process.env.MONGO_URI, {
      autoIndex: false,
      autoCreate: false,
      readPreference: 'primary',
      maxPoolSize: 1,
      serverSelectionTimeoutMS: 10_000,
    });
    connected = true;

    const result = await recoverStuckCodeUploads(mongoose.connection, {
      dryRun: !parsed.apply,
      writersPaused: parsed.writersPaused,
      tenantId: parsed.noTenant ? null : parsed.tenantId,
      userId: parsed.userId,
      fileId: parsed.fileId,
      includeUnclassified: parsed.includeUnclassified,
      includeSearch: parsed.includeSearch,
      batchSize: parsed.batchSize,
      recordLimit: parsed.recordLimit,
    });

    console.log(JSON.stringify(result, null, 2));
    if (parsed.apply && (result.skippedChanged > 0 || result.skippedMalformed > 0)) {
      process.exitCode = 2;
    }
  } catch (error) {
    primaryError = error;
    if (error instanceof CodeUploadRecoveryError) {
      console.log(
        JSON.stringify(
          {
            error: 'Code upload recovery failed after partial progress',
            partialResult: error.partialResult,
          },
          null,
          2,
        ),
      );
      console.error(
        'Code upload recovery failed mid-run. Confirmed counts are in partialResult; an in-flight update acknowledgement may have been lost. Keep writers paused and re-run dry-run.',
      );
    } else {
      // Never print raw database driver errors that could contain URIs or private document fields.
      console.error(
        'Code upload recovery failed. Check MONGO_URI and database connectivity, keep writers paused, and re-run dry-run.',
      );
    }
    process.exitCode = 1;
  } finally {
    if (connected) {
      try {
        await mongoose.disconnect();
      } catch {
        if (!primaryError) {
          console.error('Code upload recovery completed, but disconnecting from MongoDB failed.');
          process.exitCode = 1;
        }
      }
    }
  }
})();
