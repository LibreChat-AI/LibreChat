jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

const mockExtract = jest.fn();
jest.mock('./run', () => ({
  extractInvokedSkillsFromPayload: (...args: unknown[]) => mockExtract(...args),
}));

import { executionFixture } from './authority/execution.helper';
import { getMCPRequestContext } from '~/mcp/request';
import { Readable } from 'stream';
import { Types } from 'mongoose';
import { logger } from '@librechat/data-schemas';
import type { CodeEnvRef } from 'librechat-data-provider';
import type {
  PrimeInvokedSkillsDeps,
  PrimeInvokedSkillsForProfilesDeps,
  PrimeSkillFilesParams,
} from './skillFiles';
import { primeInvokedSkills, primeInvokedSkillsForProfiles, primeSkillFiles } from './skillFiles';
import { createSkillContentDigest } from './compatibility';
import { captureChatTurnOrigin } from './chat/origin';
import { buildSkillPrimeMessage } from './skills';
import { createCodeApiUploadRegistry } from '~/utils';

const SKILL_ID = new Types.ObjectId();
const SKILL_VERSION = 7;
const uploadRegistry = createCodeApiUploadRegistry();

function makeDeps(overrides: Partial<PrimeInvokedSkillsDeps> = {}): PrimeInvokedSkillsDeps {
  const listSkillFiles = jest.fn().mockResolvedValue([]);
  const batchUploadCodeEnvFiles = jest.fn().mockResolvedValue({
    storage_session_id: 'session-x',
    files: [],
  });
  return {
    req: {
      user: { id: 'user-1', tenantId: 'tenant-1' },
    } as unknown as PrimeInvokedSkillsDeps['req'],
    uploadRegistry,
    payload: [{ role: 'assistant', content: [] }],
    accessibleSkillIds: [SKILL_ID],
    checkSkillUse: () => ({ user: async () => null, accept: async () => true }),
    codeEnvAvailable: true,
    getSkillByName: jest.fn().mockResolvedValue({
      _id: SKILL_ID,
      name: 'brand-guidelines',
      body: 'skill body',
      version: SKILL_VERSION,
      fileCount: 2,
    }),
    listSkillFiles,
    getStrategyFunctions: jest.fn(),
    batchUploadCodeEnvFiles,
    ...overrides,
  };
}

describe('primeInvokedSkills — execute_code capability gate', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockExtract.mockReturnValue(new Set(['brand-guidelines']));
  });

  it('skips the batch-upload path when codeEnvAvailable is false', async () => {
    const deps = makeDeps({ codeEnvAvailable: false });

    const result = await primeInvokedSkills(deps);

    expect(result.skills?.get('brand-guidelines')).toBe(
      buildSkillPrimeMessage({ name: 'brand-guidelines', body: 'skill body' }, 'sandbox', {
        storedReferences: 'scriptless',
      }).content,
    );
    expect(result.skillManifest?.[0].contentDigest).toBe(createSkillContentDigest('skill body'));
    expect(deps.listSkillFiles).not.toHaveBeenCalled();
    expect(deps.batchUploadCodeEnvFiles).not.toHaveBeenCalled();
  });

  it('restores no earlier skills when the run grant omits skills', async () => {
    const deps = makeDeps({ skillNames: ['brand-guidelines'] });
    const grant = await executionFixture();
    await grant.factory.attach(getMCPRequestContext(deps.req)!, grant.identity, 'invoke');
    const result = await primeInvokedSkillsForProfiles({
      ...deps,
      agentId: grant.identity.agentId,
      executionProfiles: [],
    });
    expect(result.skills?.size ?? 0).toBe(0);
  });

  it('resolves explicit actor-head names without scanning message history', async () => {
    mockExtract.mockReturnValue(new Set());
    const deps = makeDeps({ payload: undefined, skillNames: ['brand-guidelines'] });

    const result = await primeInvokedSkills(deps);

    expect(deps.getSkillByName).toHaveBeenCalledWith(
      'brand-guidelines',
      [SKILL_ID],
      expect.anything(),
    );
    expect(result.skillManifest).toEqual([
      {
        id: SKILL_ID.toString(),
        name: 'brand-guidelines',
        version: SKILL_VERSION,
        contentDigest: expect.any(String),
      },
    ]);
  });

  describe('skills the turn already loaded', () => {
    const loaded = { id: SKILL_ID.toString(), name: 'brand-guidelines', body: 'loaded body' };

    it('uses the record without reading the skill again', async () => {
      const resolvedSkills = [{ ...loaded, version: SKILL_VERSION, fileCount: 0 }];
      const deps = makeDeps({ resolvedSkills });

      const { skills, skillManifest } = await primeInvokedSkills(deps);

      expect(deps.getSkillByName).not.toHaveBeenCalled();
      expect(deps.listSkillFiles).not.toHaveBeenCalled();
      expect(skills?.get('brand-guidelines')).toContain('loaded body');
      expect(skillManifest).toMatchObject([{ id: loaded.id, version: SKILL_VERSION }]);
    });

    it('reads that exact skill when the record does not say how many files it has', async () => {
      const other = new Types.ObjectId();
      const deps = makeDeps({ resolvedSkills: [loaded], accessibleSkillIds: [other, SKILL_ID] });

      await primeInvokedSkills(deps);

      expect(deps.getSkillByName).toHaveBeenCalledWith(
        'brand-guidelines',
        [SKILL_ID],
        expect.anything(),
      );
    });

    it('ignores a record the caller has no access to', async () => {
      const other = new Types.ObjectId();
      const resolvedSkills = [{ ...loaded, version: SKILL_VERSION, fileCount: 1 }];
      const deps = makeDeps({ resolvedSkills, accessibleSkillIds: [other] });

      await primeInvokedSkills(deps);

      expect(deps.getSkillByName).toHaveBeenCalledWith(
        'brand-guidelines',
        [other],
        expect.anything(),
      );
    });
  });

  it('ends a review skill the caller wrote with the learning footer, except for a trigger run', async () => {
    const skill = { _id: SKILL_ID, name: 'brand-guidelines', body: 'skill body', version: 1 };
    const learning = (extra: object = {}) =>
      makeDeps({
        codeEnvAvailable: false,
        skillAuthoringAvailable: true,
        req: {
          user: { id: 'user-1' },
          config: { endpoints: { agents: { skills: { learning: { enabled: true } } } } },
          ...extra,
        } as unknown as PrimeInvokedSkillsDeps['req'],
        getSkillByName: jest.fn().mockResolvedValue({
          ...skill,
          fileCount: 0,
          author: 'user-1',
          source: 'inline',
          learning: 'review',
        }),
      });

    const guided = await primeInvokedSkills(learning());
    expect(guided.skills?.get('brand-guidelines')).toBe(
      buildSkillPrimeMessage(skill, 'sandbox', { guidance: true }).content,
    );
    expect(guided.skillManifest?.[0].contentDigest).toBe(createSkillContentDigest('skill body'));

    const triggered = {};
    captureChatTurnOrigin(triggered, { triggered: true });
    const unguided = await primeInvokedSkills(learning(triggered));
    expect(unguided.skills?.get('brand-guidelines')).toBe(buildSkillPrimeMessage(skill).content);
  });

  it('enters the batch-upload path when codeEnvAvailable is true', async () => {
    const deps = makeDeps({ codeEnvAvailable: true });

    await primeInvokedSkills(deps);

    expect(deps.listSkillFiles).toHaveBeenCalledWith(SKILL_ID, SKILL_VERSION);
  });

  it('shares one retry-wait budget across historical skill uploads', async () => {
    const skillIds = [new Types.ObjectId(), new Types.ObjectId()];
    const skillNames = ['first-skill', 'second-skill'];
    mockExtract.mockReturnValue(new Set(skillNames));
    const getSkillByName = jest.fn(async (name: string) => {
      const index = skillNames.indexOf(name);
      return {
        _id: skillIds[index],
        name,
        body: `${name} body`,
        version: 1,
        fileCount: 1,
      };
    });
    const listSkillFiles = jest.fn(async () => [
      {
        relativePath: 'assets/style.md',
        filename: 'style.md',
        filepath: '/storage/style.md',
        source: 's3',
        bytes: 5,
      },
    ]);
    const attempts = new Map<string, number>();
    const batchUploadCodeEnvFiles = jest.fn(async ({ id }: { id: string }) => {
      const attempt = (attempts.get(id) ?? 0) + 1;
      attempts.set(id, attempt);
      if (attempt === 1) {
        const error = new Error('Request failed with status code 429') as Error & {
          isAxiosError: boolean;
          response: { status: number; headers: Record<string, string> };
        };
        error.isAxiosError = true;
        error.response = { status: 429, headers: { 'retry-after': '0' } };
        throw error;
      }
      const name = skillNames[skillIds.findIndex((skillId) => skillId.toString() === id)];
      return {
        storage_session_id: `session-${name}`,
        files: [{ fileId: `file-${name}`, filename: `skills/${name}/assets/style.md` }],
      };
    });
    const deps = makeDeps({
      getSkillByName,
      listSkillFiles,
      getStrategyFunctions: jest.fn().mockReturnValue({
        getDownloadStream: jest.fn().mockResolvedValue(Readable.from(Buffer.from('style'))),
      }),
      batchUploadCodeEnvFiles,
    });
    deps.req.config = {
      endpoints: { agents: { codeApiUploadConcurrency: 1, codeApiMaxRetryWaitMs: 1_000 } },
    } as never;

    const result = await primeInvokedSkills(deps);

    expect(batchUploadCodeEnvFiles).toHaveBeenCalledTimes(3);
    expect(result.initialSessions?.get('execute_code')?.files).toHaveLength(1);
  });

  it('calls batchUploadCodeEnvFiles without an apiKey when files are returned', async () => {
    const fileRecords = [
      {
        relativePath: 'assets/style.md',
        filename: 'style.md',
        filepath: '/storage/brand-guidelines/assets/style.md',
        source: 's3',
        bytes: 256,
      },
    ];
    const listSkillFiles = jest.fn().mockResolvedValue(fileRecords);
    const getStrategyFunctions = jest.fn().mockReturnValue({
      getDownloadStream: jest.fn().mockResolvedValue(Readable.from(Buffer.from(''))),
    });
    const batchUploadCodeEnvFiles = jest.fn().mockResolvedValue({
      storage_session_id: 'session-42',
      files: [{ fileId: 'file-1', filename: 'skills/brand-guidelines/assets/style.md' }],
    });

    const deps = makeDeps({
      codeEnvAvailable: true,
      listSkillFiles,
      getStrategyFunctions,
      batchUploadCodeEnvFiles,
      codeExecutionContext: {
        baseUrl: 'https://stateful-code.example.com',
        executionProfile: 'stateful',
      },
    });

    await primeInvokedSkills(deps);

    expect(batchUploadCodeEnvFiles).toHaveBeenCalledTimes(1);
    const [uploadArgs] = batchUploadCodeEnvFiles.mock.calls[0];
    expect(uploadArgs).not.toHaveProperty('apiKey');
    expect(uploadArgs).not.toHaveProperty('entity_id');
    expect(uploadArgs.read_only).toBe(true);
    /* Resource identity for codeapi's sessionKey: skill files share
     * cross-user-within-tenant under `<tenant>:skill:<id>:v:<version>`.
     * Without these on the upload, codeapi falls back to user bucketing
     * and skill-cache invalidation (driven by version bump on edit)
     * never fires. See codeapi #1455 (option α). */
    expect(uploadArgs.kind).toBe('skill');
    expect(uploadArgs.id).toBe(SKILL_ID.toString());
    expect(uploadArgs.version).toBe(SKILL_VERSION);
    expect(uploadArgs.codeApiBaseUrl).toBe('https://stateful-code.example.com');
    expect(uploadArgs.executionProfile).toBe('stateful');
    expect(uploadArgs.files).toHaveLength(fileRecords.length + 1);
    expect(uploadArgs.files.map((f: { filename: string }) => f.filename)).toEqual(
      expect.arrayContaining([
        'skills/brand-guidelines/SKILL.md',
        'skills/brand-guidelines/assets/style.md',
      ]),
    );
  });

  it('propagates a blocked historical bundle before reconstructing invoked skills', async () => {
    const protectedValue = 'sk-historical-prime-secret';
    const batchUploadCodeEnvFiles = jest.fn();
    const deps = makeDeps({
      req: {
        user: { id: 'user-1' },
        config: {
          filters: {
            skills: {
              pii: {
                fields: ['file_text'],
                starterPatterns: ['sk_prefix'],
              },
            },
          },
        },
      } as PrimeInvokedSkillsDeps['req'],
      listSkillFiles: jest.fn().mockResolvedValue([
        {
          relativePath: 'assets/private.md',
          filename: 'private.md',
          filepath: '/storage/brand-guidelines/assets/private.md',
          source: 's3',
          bytes: protectedValue.length,
        },
      ]),
      getStrategyFunctions: jest.fn().mockReturnValue({
        getDownloadStream: jest.fn().mockResolvedValue(Readable.from(Buffer.from(protectedValue))),
      }),
      batchUploadCodeEnvFiles,
    });

    await expect(primeInvokedSkills(deps)).rejects.toMatchObject({
      code: 'content_filter_block',
      body: { source: 'skill', field: 'file_text' },
    });
    expect(batchUploadCodeEnvFiles).not.toHaveBeenCalled();
  });

  it('re-inspects active cached file references after a policy is enabled', async () => {
    const protectedValue = 'sk-active-cached-secret';
    const batchUploadCodeEnvFiles = jest.fn();
    const deps = makeDeps({
      req: {
        user: { id: 'user-1' },
        config: {
          filters: {
            skills: {
              pii: {
                fields: ['file_text'],
                starterPatterns: ['sk_prefix'],
              },
            },
          },
        },
      } as PrimeInvokedSkillsDeps['req'],
      listSkillFiles: jest.fn().mockResolvedValue([
        {
          relativePath: 'assets/private.md',
          filename: 'private.md',
          filepath: '/storage/brand-guidelines/assets/private.md',
          source: 's3',
          bytes: protectedValue.length,
          codeEnvRef: {
            kind: 'skill',
            id: SKILL_ID.toString(),
            storage_session_id: 'session-active',
            file_id: 'file-active',
            version: SKILL_VERSION,
          },
        },
      ]),
      getStrategyFunctions: jest.fn().mockReturnValue({
        getDownloadStream: jest.fn().mockResolvedValue(Readable.from(Buffer.from(protectedValue))),
      }),
      batchUploadCodeEnvFiles,
      getSessionInfo: jest.fn().mockResolvedValue('2026-05-06T00:00:00Z'),
      checkIfActive: jest.fn().mockReturnValue(true),
    });

    await expect(primeInvokedSkills(deps)).rejects.toMatchObject({
      code: 'content_filter_block',
      body: { source: 'skill', field: 'file_text' },
    });
    expect(batchUploadCodeEnvFiles).not.toHaveBeenCalled();
  });

  it('reuses the aggregate active-session cache for metadata-only filters', async () => {
    const getStrategyFunctions = jest.fn();
    const batchUploadCodeEnvFiles = jest.fn();
    const deps = makeDeps({
      req: {
        user: { id: 'user-1' },
        config: {
          filters: {
            files: {
              pii: {
                fields: ['name'],
                starterPatterns: ['sk_prefix'],
              },
            },
          },
        },
      } as PrimeInvokedSkillsDeps['req'],
      listSkillFiles: jest.fn().mockResolvedValue([
        {
          relativePath: 'assets/style.md',
          filename: 'style.md',
          filepath: '/storage/brand-guidelines/assets/style.md',
          source: 's3',
          bytes: 256,
          codeEnvRef: {
            kind: 'skill',
            id: SKILL_ID.toString(),
            storage_session_id: 'session-active',
            file_id: 'file-active',
            version: SKILL_VERSION,
          },
        },
      ]),
      getStrategyFunctions,
      batchUploadCodeEnvFiles,
      getSessionInfo: jest.fn().mockResolvedValue('2026-05-06T00:00:00Z'),
      checkIfActive: jest.fn().mockReturnValue(true),
    });

    const result = await primeInvokedSkills(deps);

    expect(getStrategyFunctions).not.toHaveBeenCalled();
    expect(batchUploadCodeEnvFiles).not.toHaveBeenCalled();
    expect(result.initialSessions?.get('execute_code')?.files).toEqual([
      expect.objectContaining({
        id: 'file-active',
        name: 'skills/brand-guidelines/assets/style.md',
      }),
    ]);
  });

  it('re-inspects invoked skill bodies that have no bundled files', async () => {
    const deps = makeDeps({
      req: {
        user: { id: 'user-1' },
        config: {
          filters: {
            skills: {
              pii: {
                fields: ['instructions'],
                starterPatterns: ['sk_prefix'],
              },
            },
          },
        },
      } as PrimeInvokedSkillsDeps['req'],
      codeEnvAvailable: false,
      getSkillByName: jest.fn().mockResolvedValue({
        _id: SKILL_ID,
        name: 'brand-guidelines',
        body: 'historical sk-body-secret',
        version: SKILL_VERSION,
        fileCount: 0,
      }),
    });

    await expect(primeInvokedSkills(deps)).rejects.toMatchObject({
      code: 'content_filter_block',
      body: { source: 'skill', field: 'instructions' },
    });
  });

  it('classifies the stored SKILL.md body as extracted file text', async () => {
    const deps = makeDeps({
      req: {
        user: { id: 'user-1' },
        config: {
          filters: {
            files: {
              pii: {
                fields: ['extracted_text'],
                starterPatterns: ['sk_prefix'],
              },
            },
          },
        },
      } as PrimeInvokedSkillsDeps['req'],
      codeEnvAvailable: false,
      getSkillByName: jest.fn().mockResolvedValue({
        _id: SKILL_ID,
        name: 'brand-guidelines',
        body: 'historical sk-body-secret',
        version: SKILL_VERSION,
        fileCount: 0,
      }),
    });

    await expect(primeInvokedSkills(deps)).rejects.toMatchObject({
      code: 'content_filter_block',
      body: { source: 'file', field: 'extracted_text' },
    });
  });

  it('returns {} early when no skills were invoked, regardless of capability', async () => {
    mockExtract.mockReturnValue(new Set());
    const deps = makeDeps({ codeEnvAvailable: true });

    const result = await primeInvokedSkills(deps);

    expect(result).toEqual({});
    expect(deps.getSkillByName).not.toHaveBeenCalled();
  });

  it('writes kind/version/storage_session_id on every cached file after a fresh upload', async () => {
    /* Per-file refs in `CodeSessionContext.files` carry the resource
     * identity (kind=skill, id=skillId, version=skill.version) so
     * codeapi can derive the right sessionKey. Cache scope is per
     * (tenant, kind, id, version) — bumping the skill version
     * naturally invalidates the prior cache. */
    const listSkillFiles = jest.fn().mockResolvedValue([
      {
        relativePath: 'assets/style.md',
        filename: 'style.md',
        filepath: '/storage/brand-guidelines/assets/style.md',
        source: 's3',
        bytes: 256,
      },
    ]);
    const getStrategyFunctions = jest.fn().mockReturnValue({
      getDownloadStream: jest.fn().mockResolvedValue(Readable.from(Buffer.from(''))),
    });
    const batchUploadCodeEnvFiles = jest.fn().mockResolvedValue({
      storage_session_id: 'session-42',
      files: [{ fileId: 'file-1', filename: 'skills/brand-guidelines/assets/style.md' }],
    });

    const deps = makeDeps({
      codeEnvAvailable: true,
      listSkillFiles,
      getStrategyFunctions,
      batchUploadCodeEnvFiles,
    });

    const result = await primeInvokedSkills(deps);

    const codeSession = result.initialSessions?.get('execute_code');
    expect(codeSession?.files).toEqual([
      {
        id: 'file-1',
        /* `resource_id` is the skill `_id` — drives codeapi's
         * sessionKey re-derivation. Distinct from `id` (the storage
         * file_id). The split fixes the shared-kind 403 mismatch
         * where codeapi computed sessionKey from the storage nanoid
         * instead of the skill _id. */
        resource_id: SKILL_ID.toString(),
        name: 'skills/brand-guidelines/assets/style.md',
        storage_session_id: 'session-42',
        kind: 'skill',
        version: SKILL_VERSION,
      },
    ]);
  });

  it('awaits updateSkillFileCodeEnvIds before resolving to avoid concurrent-prime cache misses', async () => {
    /* Concurrency regression: when many users hit the same skill at
     * once, fire-and-forget keeps the cache in miss-steady-state for
     * the burst — User N's prime reads SkillFile docs before User N-1's
     * persist commits, sees no codeEnvRef, re-uploads, and fires its
     * own forget that User N+1 also races. Awaiting the persist before
     * the prime resolves ensures the next concurrent caller observes
     * the cache pointer instead of racing a write. */
    const fileRecords = [
      {
        relativePath: 'assets/style.md',
        filename: 'style.md',
        filepath: '/storage/brand-guidelines/assets/style.md',
        source: 's3',
        bytes: 256,
      },
    ];
    const listSkillFiles = jest.fn().mockResolvedValue(fileRecords);
    const getStrategyFunctions = jest.fn().mockReturnValue({
      getDownloadStream: jest.fn().mockResolvedValue(Readable.from(Buffer.from(''))),
    });
    const batchUploadCodeEnvFiles = jest.fn().mockResolvedValue({
      storage_session_id: 'session-42',
      files: [{ fileId: 'file-1', filename: 'skills/brand-guidelines/assets/style.md' }],
    });

    /* Defer resolution so we can assert the prime hasn't returned yet
     * — proves the call site is awaiting, not fire-and-forget. */
    let resolvePersist!: (v: { matchedCount: number; modifiedCount: number }) => void;
    const persistGate = new Promise<{ matchedCount: number; modifiedCount: number }>((r) => {
      resolvePersist = r;
    });
    const updateSkillFileCodeEnvIds = jest.fn().mockReturnValue(persistGate);

    const deps = makeDeps({
      codeEnvAvailable: true,
      listSkillFiles,
      getStrategyFunctions,
      batchUploadCodeEnvFiles,
      updateSkillFileCodeEnvIds,
    });

    let resolved = false;
    const primePromise = primeInvokedSkills(deps).then((r) => {
      resolved = true;
      return r;
    });

    /* Drain the microtask queue. The prime should still be pending
     * because persistGate hasn't resolved. */
    await new Promise((r) => setImmediate(r));
    expect(resolved).toBe(false);

    /* Resolve as a successful write to confirm the prime completes
     * after the persist returns. */
    resolvePersist({ matchedCount: 1, modifiedCount: 1 });
    await primePromise;

    expect(updateSkillFileCodeEnvIds).toHaveBeenCalledTimes(1);
    const [updates] = updateSkillFileCodeEnvIds.mock.calls[0];
    expect(updates).toEqual([
      {
        skillId: SKILL_ID,
        relativePath: 'assets/style.md',
        codeEnvRef: {
          kind: 'skill',
          id: SKILL_ID.toString(),
          storage_session_id: 'session-42',
          file_id: 'file-1',
          version: SKILL_VERSION,
          executionProfile: 'default',
        },
      },
    ]);
  });

  it('reads codeEnvRef in the cached-skills hot path', async () => {
    /* When all skill files are still active in codeapi, primeInvokedSkills
     * skips the batch upload entirely and reconstructs file refs from
     * each skill file's persisted `codeEnvRef`. The kind/version travel
     * through to `CodeSessionContext.files` so the next exec carries
     * them on `_injected_files` for codeapi's sessionKey derivation. */
    const listSkillFiles = jest.fn().mockResolvedValue([
      {
        relativePath: 'assets/style.md',
        filename: 'style.md',
        filepath: '/storage/brand-guidelines/assets/style.md',
        source: 's3',
        bytes: 256,
        codeEnvRef: {
          kind: 'skill',
          id: SKILL_ID.toString(),
          storage_session_id: 'session-cached',
          file_id: 'file-cached',
          version: SKILL_VERSION,
        },
      },
    ]);
    const batchUploadCodeEnvFiles = jest.fn();
    const getSessionInfo = jest.fn().mockResolvedValue('2026-05-06T00:00:00Z');
    const deps = makeDeps({
      codeEnvAvailable: true,
      listSkillFiles,
      batchUploadCodeEnvFiles,
      getSessionInfo,
      checkIfActive: jest.fn().mockReturnValue(true),
    });

    const result = await primeInvokedSkills(deps);

    expect(batchUploadCodeEnvFiles).not.toHaveBeenCalled();
    expect(getSessionInfo).toHaveBeenCalledWith(
      {
        kind: 'skill',
        id: SKILL_ID.toString(),
        storage_session_id: 'session-cached',
        file_id: 'file-cached',
        version: SKILL_VERSION,
      },
      deps.req,
      undefined,
      undefined,
    );
    const codeSession = result.initialSessions?.get('execute_code');
    expect(codeSession?.files).toEqual([
      {
        id: 'file-cached',
        /* From the cache-hit path: pulls `resource_id` directly off
         * the persisted `codeEnvRef.id` (the skill `_id`). */
        resource_id: SKILL_ID.toString(),
        name: 'skills/brand-guidelines/assets/style.md',
        storage_session_id: 'session-cached',
        kind: 'skill',
        version: SKILL_VERSION,
      },
    ]);
  });

  it('falls through to per-skill upload when codeEnvRef version is stale', async () => {
    const listSkillFiles = jest.fn().mockResolvedValue([
      {
        relativePath: 'assets/style.md',
        filename: 'style.md',
        filepath: '/storage/brand-guidelines/assets/style.md',
        source: 's3',
        bytes: 256,
        codeEnvRef: {
          kind: 'skill',
          id: SKILL_ID.toString(),
          storage_session_id: 'session-stale',
          file_id: 'file-stale',
          version: SKILL_VERSION - 1, // stale: one version behind
        },
      },
    ]);
    const batchUploadCodeEnvFiles = jest.fn().mockResolvedValue({
      storage_session_id: 'session-fresh',
      files: [{ fileId: 'file-fresh', filename: 'skills/brand-guidelines/assets/style.md' }],
    });
    const getStrategyFunctions = jest.fn().mockReturnValue({
      getDownloadStream: jest.fn().mockResolvedValue(Readable.from(Buffer.from('style'))),
    });
    const getSessionInfo = jest.fn();
    const deps = makeDeps({
      codeEnvAvailable: true,
      listSkillFiles,
      batchUploadCodeEnvFiles,
      getStrategyFunctions,
      getSessionInfo,
      checkIfActive: jest.fn().mockReturnValue(true),
    });

    const result = await primeInvokedSkills(deps);

    expect(getSessionInfo).not.toHaveBeenCalled();
    expect(batchUploadCodeEnvFiles).toHaveBeenCalledTimes(1);
    const codeSession = result.initialSessions?.get('execute_code');
    expect(codeSession?.files?.[0]?.version).toBe(SKILL_VERSION);
  });
});

describe('primeInvokedSkills: files under references/', () => {
  const file = (relativePath: string, codeEnvRef?: CodeEnvRef) => ({
    relativePath,
    filename: relativePath,
    filepath: `/storage/${relativePath}`,
    source: 's3',
    bytes: 5,
    ...(codeEnvRef ? { codeEnvRef } : {}),
  });
  const skillWith = (body: string) => ({
    _id: SKILL_ID,
    name: 'brand-guidelines',
    body,
    version: SKILL_VERSION,
    fileCount: 2,
  });

  function setup({
    files = [file('references/style.md'), file('scripts/run.py')],
    body = 'skill body',
    codeEnvFiles,
  }: {
    files?: ReturnType<typeof file>[];
    body?: string;
    codeEnvFiles?: 'all' | 'nonReference';
  } = {}) {
    const sent: string[][] = [];
    const deps = makeDeps({
      req: {
        user: { id: 'user-1', tenantId: 'tenant-1' },
        config: { endpoints: { agents: { skills: { codeEnvFiles } } } },
      } as unknown as PrimeInvokedSkillsDeps['req'],
      getSkillByName: jest.fn().mockResolvedValue(skillWith(body)),
      listSkillFiles: jest.fn().mockResolvedValue(files),
      getStrategyFunctions: jest.fn().mockReturnValue({
        getDownloadStream: jest.fn(async () => Readable.from(Buffer.from('text'))),
      }),
      batchUploadCodeEnvFiles: jest.fn(async (params) => {
        const names = params.files.map(({ filename }: { filename: string }) => filename);
        sent.push(names);
        return {
          storage_session_id: 'session-1',
          files: names.map((filename: string) => ({ fileId: filename, filename })),
        };
      }),
    });
    return { deps, sent };
  }

  beforeEach(() => {
    jest.clearAllMocks();
    mockExtract.mockReturnValue(new Set(['brand-guidelines']));
  });

  it.each([
    ['the setting is nonReference', { codeEnvFiles: 'nonReference' as const }],
    ['SKILL.md refuses them', { body: '---\ncode-env-references: false\n---\nskill body' }],
  ])('stay in skill storage when %s, and the model is told so', async (_name, options) => {
    const { deps, sent } = setup(options);

    const { skills, initialSessions } = await primeInvokedSkills(deps);

    expect(sent).toEqual([
      ['skills/brand-guidelines/SKILL.md', 'skills/brand-guidelines/scripts/run.py'],
    ]);
    expect(initialSessions?.get('execute_code')?.files?.map(({ name }) => name)).toEqual([
      'skills/brand-guidelines/scripts/run.py',
    ]);
    expect(skills?.get('brand-guidelines')).toContain(
      'not in the code environment, so commands and scripts cannot open them. Read them with `read_file` at "skills/brand-guidelines/references/{file}"',
    );
  });

  it('follow the scripts of the skill by default, under one text that holds either way', async () => {
    const scripted = setup();
    const scriptless = setup({ files: [file('references/style.md'), file('assets/logo.svg')] });

    const [withScripts, without] = await Promise.all([
      primeInvokedSkills(scripted.deps),
      primeInvokedSkills(scriptless.deps),
    ]);

    expect(scripted.sent.flat()).toContain('skills/brand-guidelines/references/style.md');
    expect(scriptless.sent).toEqual([
      ['skills/brand-guidelines/SKILL.md', 'skills/brand-guidelines/assets/logo.svg'],
    ]);
    const text = withScripts.skills?.get('brand-guidelines');
    expect(text).toContain(
      'Read files under references/ with `read_file` at "skills/brand-guidelines/references/{file}". Commands and scripts can open them only if this skill has files under scripts/.',
    );
    expect(without.skills?.get('brand-guidelines')).toBe(text);
  });

  it.each([
    ['the setting is all', { codeEnvFiles: 'all' as const, files: [file('references/style.md')] }],
    [
      'SKILL.md asks for them',
      {
        body: '---\ncode-env-references: true\n---\nskill body',
        files: [file('references/style.md')],
      },
    ],
  ])('are uploaded without any script when %s', async (_name, options) => {
    const { deps, sent } = setup(options);

    const { skills } = await primeInvokedSkills(deps);

    expect(sent.flat()).toContain('skills/brand-guidelines/references/style.md');
    expect(skills?.get('brand-guidelines')).not.toContain('read_file');
  });

  it('cause no upload at all when the skill has nothing else', async () => {
    const { deps, sent } = setup({ files: [file('references/style.md')] });

    const { skills, initialSessions } = await primeInvokedSkills(deps);

    expect(sent).toEqual([]);
    expect(initialSessions).toBeUndefined();
    expect(skills?.has('brand-guidelines')).toBe(true);
  });

  it('do not stop an active session of the other files from being reused', async () => {
    const { deps, sent } = setup({
      files: [
        file('references/style.md'),
        file('assets/logo.svg', {
          kind: 'skill',
          id: SKILL_ID.toString(),
          storage_session_id: 'session-active',
          file_id: 'file-active',
          version: SKILL_VERSION,
        }),
      ],
    });
    deps.getSessionInfo = jest.fn().mockResolvedValue(new Date().toISOString());
    deps.checkIfActive = () => true;

    const { initialSessions } = await primeInvokedSkills(deps);

    expect(sent).toEqual([]);
    expect(initialSessions?.get('execute_code')?.files).toMatchObject([{ id: 'file-active' }]);
  });
});

describe('primeInvokedSkillsForProfiles', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockExtract.mockReturnValue(new Set(['brand-guidelines']));
  });

  it('uploads and seeds historical skill files separately for every Code API deployment', async () => {
    const listSkillFiles = jest.fn().mockResolvedValue([
      {
        relativePath: 'assets/style.md',
        filename: 'style.md',
        filepath: '/storage/brand-guidelines/assets/style.md',
        source: 's3',
        bytes: 256,
      },
    ]);
    const getStrategyFunctions = jest.fn().mockReturnValue({
      getDownloadStream: jest.fn().mockResolvedValue(Readable.from(Buffer.from('style'))),
    });
    const batchUploadCodeEnvFiles = jest
      .fn()
      .mockImplementation(({ executionProfile, codeApiBaseUrl }) => ({
        storage_session_id: `${executionProfile}-${new URL(codeApiBaseUrl).hostname}-session`,
        files: [
          {
            fileId: `${executionProfile}-${new URL(codeApiBaseUrl).hostname}-file`,
            filename: 'skills/brand-guidelines/assets/style.md',
          },
        ],
      }));
    const updateSkillFileCodeEnvIds = jest.fn().mockResolvedValue({
      matchedCount: 1,
      modifiedCount: 1,
    });
    const {
      codeEnvAvailable: _codeEnvAvailable,
      codeExecutionContext: _codeExecutionContext,
      ...baseDeps
    } = makeDeps({
      listSkillFiles,
      getStrategyFunctions,
      batchUploadCodeEnvFiles,
      updateSkillFileCodeEnvIds,
    });
    const statefulKey = 'execute_code:stateful:v2:user:abc';
    const secondStatefulKey = 'execute_code:stateful:v2:user:def';
    const deps: PrimeInvokedSkillsForProfilesDeps = {
      ...baseDeps,
      agentId: 'root',
      executionProfiles: [
        {
          codeExecutionContext: {
            baseUrl: 'https://code.example.com/v1',
            codeSessionKey: 'execute_code',
            executionProfile: 'default',
            statefulSessions: false,
          },
          codeSessionKeys: ['execute_code'],
        },
        {
          codeExecutionContext: {
            baseUrl: 'https://stateful.example.com/v1',
            codeSessionKey: statefulKey,
            executionProfile: 'stateful',
            executionRouteKey: 'stateful:first',
            runtimeSessionHint: 'v2:user:abc',
            statefulSessions: true,
          },
          codeSessionKeys: [statefulKey],
        },
        {
          codeExecutionContext: {
            baseUrl: 'https://second-stateful.example.com/v1',
            codeSessionKey: secondStatefulKey,
            executionProfile: 'stateful',
            executionRouteKey: 'stateful:second',
            runtimeSessionHint: 'v2:user:def',
            statefulSessions: true,
          },
          codeSessionKeys: [secondStatefulKey],
        },
      ],
    };

    const result = await primeInvokedSkillsForProfiles(deps);

    expect(batchUploadCodeEnvFiles).toHaveBeenCalledTimes(3);
    expect(
      batchUploadCodeEnvFiles.mock.calls.map(([args]) => args.executionProfile).sort(),
    ).toEqual(['default', 'stateful', 'stateful']);
    expect(result.initialSessions?.get('execute_code')?.files?.map((file) => file.id)).toEqual([
      'default-code.example.com-file',
    ]);
    expect(result.initialSessions?.get(statefulKey)?.files?.map((file) => file.id)).toEqual([
      'stateful-stateful.example.com-file',
    ]);
    expect(result.initialSessions?.get(secondStatefulKey)?.files?.map((file) => file.id)).toEqual([
      'stateful-second-stateful.example.com-file',
    ]);
    expect(updateSkillFileCodeEnvIds).toHaveBeenCalledTimes(3);
    expect(
      updateSkillFileCodeEnvIds.mock.calls
        .map(([updates]) => updates[0].codeEnvRef.executionProfile)
        .sort(),
    ).toEqual(['default', 'stateful', 'stateful']);
    expect(
      updateSkillFileCodeEnvIds.mock.calls
        .map(([updates]) => updates[0].codeEnvRef.executionRouteKey)
        .filter(Boolean)
        .sort(),
    ).toEqual(['stateful:first', 'stateful:second']);
  });

  it('shares one retry-wait budget across execution profiles', async () => {
    const file = {
      relativePath: 'assets/style.md',
      filename: 'style.md',
      filepath: '/storage/style.md',
      source: 's3',
      bytes: 5,
    };
    const attempts = new Map<string, number>();
    const batchUploadCodeEnvFiles = jest.fn(
      async ({ executionProfile }: { executionProfile?: string }) => {
        const profile = executionProfile ?? 'default';
        const attempt = (attempts.get(profile) ?? 0) + 1;
        attempts.set(profile, attempt);
        if (attempt === 1) {
          if (profile === 'stateful') {
            await new Promise((resolve) => setTimeout(resolve, 500));
          }
          const error = Object.assign(new Error('Request failed with status code 429'), {
            isAxiosError: true,
            response: { status: 429, headers: { 'retry-after': '0' } },
          });
          throw error;
        }
        return {
          storage_session_id: `${profile}-session`,
          files: [
            {
              fileId: `${profile}-file`,
              filename: 'skills/brand-guidelines/assets/style.md',
            },
          ],
        };
      },
    );
    const { codeEnvAvailable: _codeEnvAvailable, ...baseDeps } = makeDeps({
      listSkillFiles: jest.fn().mockResolvedValue([file]),
      getStrategyFunctions: jest.fn().mockReturnValue({
        getDownloadStream: jest.fn().mockResolvedValue(Readable.from(Buffer.from('style'))),
      }),
      batchUploadCodeEnvFiles,
    });
    baseDeps.req.config = {
      endpoints: { agents: { codeApiMaxRetryWaitMs: 1_000 } },
    } as never;

    const result = await primeInvokedSkillsForProfiles({
      ...baseDeps,
      agentId: 'root',
      executionProfiles: [
        {
          codeExecutionContext: {
            baseUrl: 'https://default.example.com/v1',
            codeSessionKey: 'execute_code',
            executionProfile: 'default',
            statefulSessions: false,
          },
          codeSessionKeys: ['execute_code'],
        },
        {
          codeExecutionContext: {
            baseUrl: 'https://stateful.example.com/v1',
            codeSessionKey: 'execute_code:stateful',
            executionProfile: 'stateful',
            executionRouteKey: 'stateful:one',
            statefulSessions: true,
          },
          codeSessionKeys: ['execute_code:stateful'],
        },
      ],
    });

    expect(batchUploadCodeEnvFiles).toHaveBeenCalledTimes(3);
    expect(result.initialSessions?.has('execute_code')).toBe(true);
    expect(result.initialSessions?.has('execute_code:stateful')).toBe(false);
  });

  it('keeps a successful profile Skill body and identity after another profile lookup fails', async () => {
    const {
      codeEnvAvailable: _codeEnvAvailable,
      codeExecutionContext: _codeExecutionContext,
      ...baseDeps
    } = makeDeps({
      getSkillByName: jest
        .fn()
        .mockRejectedValueOnce(new Error('transient lookup failure'))
        .mockResolvedValueOnce({
          _id: SKILL_ID,
          name: 'brand-guidelines',
          body: 'skill body',
          version: SKILL_VERSION,
          fileCount: 0,
        }),
    });
    const deps: PrimeInvokedSkillsForProfilesDeps = {
      ...baseDeps,
      agentId: 'root',
      executionProfiles: [
        {
          codeExecutionContext: {
            baseUrl: 'https://code.example.com/v1',
            codeSessionKey: 'execute_code',
            executionProfile: 'default',
            statefulSessions: false,
          },
          codeSessionKeys: ['execute_code'],
        },
        {
          codeExecutionContext: {
            baseUrl: 'https://stateful.example.com/v1',
            codeSessionKey: 'execute_code:stateful:v2:user:abc',
            executionProfile: 'stateful',
            statefulSessions: true,
          },
          codeSessionKeys: ['execute_code:stateful:v2:user:abc'],
        },
      ],
    };

    const result = await primeInvokedSkillsForProfiles(deps);

    expect(result.skills).toEqual(
      new Map([
        [
          'brand-guidelines',
          buildSkillPrimeMessage({ name: 'brand-guidelines', body: 'skill body' }, 'sandbox')
            .content,
        ],
      ]),
    );
    expect(result.skillManifest).toEqual([
      {
        id: SKILL_ID.toString(),
        name: 'brand-guidelines',
        version: SKILL_VERSION,
        contentDigest: expect.any(String),
      },
    ]);
  });

  it('formats primed skill bodies under $LIBRECHAT_CODE_DATA_DIR when all profiles use attached workspaces', async () => {
    const baseDeps = makeDeps({
      codeEnvAvailable: true,
      listSkillFiles: jest.fn().mockResolvedValue([]),
    });
    const result = await primeInvokedSkillsForProfiles({
      ...baseDeps,
      agentId: 'root',
      executionProfiles: [
        {
          codeExecutionContext: {
            baseUrl: 'https://attached.example.com/v1',
            codeSessionKey: 'execute_code:attached',
            executionProfile: 'stateful',
            statefulSessions: true,
            environmentType: 'attached',
            codeWorkspace: {
              environmentId: 'env-1',
              workspaceId: 'ws-1',
              operations: ['execute_command'],
            },
          },
          codeSessionKeys: ['execute_code:attached'],
        },
      ],
    });

    expect(result.skills?.get('brand-guidelines')).toBe(
      buildSkillPrimeMessage({ name: 'brand-guidelines', body: 'skill body' }, 'programmatic', {
        storedReferences: 'scriptless',
      }).content,
    );
    expect(result.skills?.get('brand-guidelines')).toContain(
      'Skill base directory: $LIBRECHAT_CODE_DATA_DIR/skills/brand-guidelines',
    );
  });

  it('uses the route-portable ${LIBRECHAT_CODE_DATA_DIR:-/mnt/data} base directory for mixed attached and sandbox profiles regardless of order', async () => {
    const baseDeps = makeDeps({
      codeEnvAvailable: true,
      listSkillFiles: jest.fn().mockResolvedValue([]),
    });
    const attachedProfile = {
      codeExecutionContext: {
        baseUrl: 'https://attached.example.com/v1',
        codeSessionKey: 'execute_code:attached',
        executionProfile: 'stateful' as const,
        statefulSessions: true,
        environmentType: 'attached' as const,
        codeWorkspace: {
          environmentId: 'env-1',
          workspaceId: 'ws-1',
          operations: ['execute_command' as const],
        },
      },
      codeSessionKeys: ['execute_code:attached'],
    };
    const sandboxProfile = {
      codeExecutionContext: {
        baseUrl: 'https://code.example.com/v1',
        codeSessionKey: 'execute_code',
        executionProfile: 'default' as const,
        statefulSessions: false,
      },
      codeSessionKeys: ['execute_code'],
    };

    const attachedFirst = await primeInvokedSkillsForProfiles({
      ...baseDeps,
      agentId: 'root',
      executionProfiles: [attachedProfile, sandboxProfile],
    });
    const sandboxFirst = await primeInvokedSkillsForProfiles({
      ...baseDeps,
      agentId: 'root',
      executionProfiles: [sandboxProfile, attachedProfile],
    });

    const expected = buildSkillPrimeMessage(
      { name: 'brand-guidelines', body: 'skill body' },
      'mixed',
      { storedReferences: 'scriptless' },
    ).content;
    expect(attachedFirst.skills?.get('brand-guidelines')).toBe(expected);
    expect(sandboxFirst.skills?.get('brand-guidelines')).toBe(expected);
    expect(expected).toContain(
      'Skill base directory: ${LIBRECHAT_CODE_DATA_DIR:-/mnt/data}/skills/brand-guidelines',
    );
  });
});

/* The tool-invoked skill loader (`handle_skill` -> `primeSkillFiles`)
 * is a separate code path from `primeInvokedSkills` (the NL-detected
 * loader). Both feed `_injected_files` on the next /exec; both must
 * carry `resource_id` end-to-end, otherwise codeapi 400s with
 * `resource_id is invalid` (`type: 'undefined'`). Tests below lock
 * that contract on the lower-level helper directly. */
function makeSkillFilesDeps(overrides: Partial<PrimeSkillFilesParams> = {}): PrimeSkillFilesParams {
  return {
    skill: {
      _id: SKILL_ID,
      name: 'brand-guidelines',
      body: 'skill body',
      version: SKILL_VERSION,
    },
    skillFiles: [],
    req: {
      user: { id: 'user-1', tenantId: 'tenant-1' },
    } as unknown as PrimeSkillFilesParams['req'],
    uploadRegistry,
    getStrategyFunctions: jest.fn().mockReturnValue({
      getDownloadStream: jest.fn().mockResolvedValue(Readable.from(Buffer.from(''))),
    }),
    batchUploadCodeEnvFiles: jest.fn().mockResolvedValue({
      storage_session_id: 'session-fresh',
      files: [
        { fileId: 'file-fresh', filename: 'skills/brand-guidelines/references/style.md' },
        { fileId: 'file-skillmd', filename: 'skills/brand-guidelines/SKILL.md' },
      ],
    }),
    ...overrides,
  };
}

describe('primeSkillFiles — resource identity propagation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('names the file whose stream failed and uploads the rest of the bundle', async () => {
    const missingPathError = Object.assign(new Error('ENOENT: /srv/skills/secret/missing.dotx'), {
      code: 'ENOENT',
    });
    const getDownloadStream = jest.fn(async (_req: unknown, filepath: string) => {
      if (filepath.endsWith('missing.dotx')) {
        throw missingPathError;
      }
      return Readable.from(Buffer.from('style'));
    });
    const deps = makeSkillFilesDeps({
      skillFiles: [
        {
          relativePath: 'masters/missing.dotx',
          filename: 'missing.dotx',
          filepath: '/srv/skills/secret/missing.dotx',
          source: 'deployment',
          bytes: 16,
        },
        {
          relativePath: 'references/style.md',
          filename: 'style.md',
          filepath: '/srv/skills/secret/style.md',
          source: 'deployment',
          bytes: 5,
        },
      ],
      getStrategyFunctions: jest.fn().mockReturnValue({ getDownloadStream }),
    });

    const result = await primeSkillFiles(deps);

    const { files } = (deps.batchUploadCodeEnvFiles as jest.Mock).mock.calls[0][0];
    expect(files.map((file: { filename: string }) => file.filename)).toEqual([
      'skills/brand-guidelines/SKILL.md',
      'skills/brand-guidelines/references/style.md',
    ]);
    expect(result?.storage_session_id).toBe('session-fresh');
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(
      '[primeSkillFiles] Failed to get stream for "masters/missing.dotx":',
      { type: 'Error' },
    );
  });

  it('reports a stored skill as not loaded when one of its files fails to open', async () => {
    const deps = makeSkillFilesDeps({
      skillFiles: ['missing', 'style'].map((name) => ({
        relativePath: `references/${name}.md`,
        filename: `${name}.md`,
        filepath: `/storage/${name}.md`,
        source: 's3',
        bytes: 5,
      })),
      getStrategyFunctions: jest.fn().mockReturnValue({
        getDownloadStream: jest.fn(async (_req: unknown, filepath: string) => {
          if (filepath.endsWith('missing.md')) {
            throw new Error('unavailable');
          }
          return Readable.from(Buffer.from('style'));
        }),
      }),
    });

    const result = await primeSkillFiles(deps);

    expect(result).toBeNull();
    expect(deps.batchUploadCodeEnvFiles).not.toHaveBeenCalled();
  });

  it('loads the rest of a bundle when a file sits on storage without downloads', async () => {
    const deps = makeSkillFilesDeps({
      skillFiles: ['missing', 'style'].map((name) => ({
        relativePath: `references/${name}.md`,
        filename: `${name}.md`,
        filepath: `/storage/${name}.md`,
        source: name === 'missing' ? 'no_download' : 'local',
        bytes: 5,
      })),
      getStrategyFunctions: jest.fn((source: string) =>
        source === 'no_download'
          ? {}
          : { getDownloadStream: jest.fn(async () => Readable.from(Buffer.from('style'))) },
      ),
    });

    const result = await primeSkillFiles(deps);

    expect(result?.files.map((file) => file.name)).toEqual([
      'skills/brand-guidelines/references/style.md',
    ]);
  });

  it('fresh-upload path: emits resource_id=skill._id, kind=skill, version on each file', async () => {
    const deps = makeSkillFilesDeps({
      skillFiles: [
        {
          relativePath: 'references/style.md',
          filename: 'style.md',
          filepath: '/storage/brand-guidelines/references/style.md',
          source: 's3',
          bytes: 256,
        },
      ],
      codeExecutionContext: {
        baseUrl: 'https://stateful-code.example.com',
        executionProfile: 'stateful',
        bridgeWorkerId: 'personal-worker-1',
      },
    });

    const result = await primeSkillFiles(deps);

    expect(deps.batchUploadCodeEnvFiles).toHaveBeenCalledWith(
      expect.objectContaining({
        codeApiBaseUrl: 'https://stateful-code.example.com',
        executionProfile: 'stateful',
        bridgeWorkerId: 'personal-worker-1',
      }),
    );

    expect(result?.files).toEqual([
      {
        id: 'file-fresh',
        resource_id: SKILL_ID.toString(),
        storage_session_id: 'session-fresh',
        name: 'skills/brand-guidelines/references/style.md',
        kind: 'skill',
        version: SKILL_VERSION,
      },
    ]);
  });

  it('cache-hit path: re-derives resource_id/kind/version from persisted codeEnvRef', async () => {
    const cachedRef = {
      kind: 'skill' as const,
      id: SKILL_ID.toString(),
      storage_session_id: 'session-cached',
      file_id: 'file-cached',
      version: SKILL_VERSION,
      executionProfile: 'stateful' as const,
    };
    const batchUploadCodeEnvFiles = jest.fn();
    const deps = makeSkillFilesDeps({
      skillFiles: [
        {
          relativePath: 'references/style.md',
          filename: 'style.md',
          filepath: '/storage/brand-guidelines/references/style.md',
          source: 's3',
          bytes: 256,
          codeEnvRef: cachedRef,
        },
      ],
      batchUploadCodeEnvFiles,
      getSessionInfo: jest.fn().mockResolvedValue('2026-05-06T00:00:00Z'),
      checkIfActive: jest.fn().mockReturnValue(true),
      codeExecutionContext: {
        baseUrl: 'https://stateful-code.example.com',
        executionProfile: 'stateful',
      },
    });

    const result = await primeSkillFiles(deps);

    expect(batchUploadCodeEnvFiles).not.toHaveBeenCalled();
    expect(deps.getSessionInfo).toHaveBeenCalledWith(
      cachedRef,
      deps.req,
      {
        baseUrl: 'https://stateful-code.example.com',
        executionProfile: 'stateful',
      },
      undefined,
    );
    expect(result?.files).toEqual([
      {
        id: 'file-cached',
        resource_id: SKILL_ID.toString(),
        storage_session_id: 'session-cached',
        name: 'skills/brand-guidelines/references/style.md',
        kind: 'skill',
        version: SKILL_VERSION,
      },
    ]);
  });

  it('reuploads cached refs from an older skill version', async () => {
    const batchUploadCodeEnvFiles = jest.fn().mockResolvedValue({
      storage_session_id: 'session-fresh',
      files: [
        { fileId: 'file-fresh', filename: 'skills/brand-guidelines/references/style.md' },
        { fileId: 'skill-md', filename: 'skills/brand-guidelines/SKILL.md' },
      ],
    });
    const getSessionInfo = jest.fn();
    const deps = makeSkillFilesDeps({
      skillFiles: [
        {
          relativePath: 'references/style.md',
          filename: 'style.md',
          filepath: '/storage/brand-guidelines/references/style.md',
          source: 's3',
          bytes: 256,
          codeEnvRef: {
            kind: 'skill',
            id: SKILL_ID.toString(),
            storage_session_id: 'session-stale',
            file_id: 'file-stale',
            version: SKILL_VERSION - 1,
          },
        },
      ],
      batchUploadCodeEnvFiles,
      getSessionInfo,
      checkIfActive: jest.fn().mockReturnValue(true),
    });

    const result = await primeSkillFiles(deps);

    expect(getSessionInfo).not.toHaveBeenCalled();
    expect(batchUploadCodeEnvFiles).toHaveBeenCalledTimes(1);
    expect(result?.files[0]).toEqual(expect.objectContaining({ version: SKILL_VERSION }));
  });

  it('reuploads a cached ref that belongs to the other execution profile', async () => {
    const batchUploadCodeEnvFiles = jest.fn().mockResolvedValue({
      storage_session_id: 'stateful-session',
      files: [
        {
          fileId: 'stateful-file',
          filename: 'skills/brand-guidelines/references/style.md',
        },
        { fileId: 'skill-md', filename: 'skills/brand-guidelines/SKILL.md' },
      ],
    });
    const getSessionInfo = jest.fn().mockResolvedValue('2026-05-06T00:00:00Z');
    const deps = makeSkillFilesDeps({
      skillFiles: [
        {
          relativePath: 'references/style.md',
          filename: 'style.md',
          filepath: '/storage/brand-guidelines/references/style.md',
          source: 's3',
          bytes: 256,
          codeEnvRef: {
            kind: 'skill',
            id: SKILL_ID.toString(),
            storage_session_id: 'default-session',
            file_id: 'default-file',
            version: SKILL_VERSION,
            executionProfile: 'default',
          },
        },
      ],
      batchUploadCodeEnvFiles,
      getSessionInfo,
      checkIfActive: jest.fn().mockReturnValue(true),
      codeExecutionContext: {
        baseUrl: 'https://stateful-code.example.com',
        executionProfile: 'stateful',
      },
    });

    const result = await primeSkillFiles(deps);

    expect(getSessionInfo).not.toHaveBeenCalled();
    expect(batchUploadCodeEnvFiles).toHaveBeenCalledWith(
      expect.objectContaining({ executionProfile: 'stateful' }),
    );
    expect(result?.files[0].id).toBe('stateful-file');
  });

  it('does not download active cached bundles for metadata-only filters', async () => {
    const getDownloadStream = jest.fn();
    const getStrategyFunctions = jest.fn().mockReturnValue({ getDownloadStream });
    const batchUploadCodeEnvFiles = jest.fn();
    const deps = makeSkillFilesDeps({
      req: {
        user: { id: 'user-1', tenantId: 'tenant-1' },
        config: {
          filters: {
            skills: {
              pii: {
                fields: ['file_name'],
                starterPatterns: ['sk_prefix'],
              },
            },
          },
        },
      } as unknown as PrimeSkillFilesParams['req'],
      skillFiles: [
        {
          relativePath: 'references/style.md',
          filename: 'style.md',
          filepath: '/storage/brand-guidelines/references/style.md',
          source: 's3',
          bytes: 256,
          codeEnvRef: {
            kind: 'skill',
            id: SKILL_ID.toString(),
            storage_session_id: 'session-cached',
            file_id: 'file-cached',
            version: SKILL_VERSION,
          },
        },
      ],
      getStrategyFunctions,
      batchUploadCodeEnvFiles,
      getSessionInfo: jest.fn().mockResolvedValue('2026-05-06T00:00:00Z'),
      checkIfActive: jest.fn().mockReturnValue(true),
    });

    await expect(primeSkillFiles(deps)).resolves.toMatchObject({
      storage_session_id: 'session-cached',
      files: [{ id: 'file-cached' }],
    });
    expect(getStrategyFunctions).not.toHaveBeenCalled();
    expect(getDownloadStream).not.toHaveBeenCalled();
    expect(batchUploadCodeEnvFiles).not.toHaveBeenCalled();
  });

  it('treats omitted fields as requiring bundled content inspection', async () => {
    const getDownloadStream = jest
      .fn()
      .mockResolvedValue(Readable.from(Buffer.from('historical sk-private-value')));
    const batchUploadCodeEnvFiles = jest.fn();
    const deps = makeSkillFilesDeps({
      req: {
        user: { id: 'user-1', tenantId: 'tenant-1' },
        config: {
          filters: {
            files: {
              pii: {
                starterPatterns: ['sk_prefix'],
              },
            },
          },
        },
      } as unknown as PrimeSkillFilesParams['req'],
      skillFiles: [
        {
          relativePath: 'references/style.md',
          filename: 'style.md',
          filepath: '/storage/brand-guidelines/references/style.md',
          source: 's3',
          bytes: 24,
          codeEnvRef: {
            kind: 'skill',
            id: SKILL_ID.toString(),
            storage_session_id: 'session-cached',
            file_id: 'file-cached',
            version: SKILL_VERSION,
          },
        },
      ],
      getStrategyFunctions: jest.fn().mockReturnValue({ getDownloadStream }),
      batchUploadCodeEnvFiles,
      getSessionInfo: jest.fn().mockResolvedValue('2026-05-06T00:00:00Z'),
      checkIfActive: jest.fn().mockReturnValue(true),
    });

    await expect(primeSkillFiles(deps)).rejects.toMatchObject({
      code: 'content_filter_block',
      body: { source: 'file', field: 'content' },
    });
    expect(getDownloadStream).toHaveBeenCalledTimes(1);
    expect(deps.getSessionInfo).not.toHaveBeenCalled();
    expect(batchUploadCodeEnvFiles).not.toHaveBeenCalled();
  });

  it('still blocks bundled file names before metadata-only cache reuse', async () => {
    const getStrategyFunctions = jest.fn();
    const batchUploadCodeEnvFiles = jest.fn();
    const deps = makeSkillFilesDeps({
      req: {
        user: { id: 'user-1' },
        config: {
          filters: {
            files: {
              pii: {
                fields: ['name'],
                starterPatterns: ['sk_prefix'],
              },
            },
          },
        },
      } as unknown as PrimeSkillFilesParams['req'],
      skillFiles: [
        {
          relativePath: 'references/sk-private-name.md',
          filename: 'sk-private-name.md',
          filepath: '/storage/brand-guidelines/references/sk-private-name.md',
          source: 's3',
          bytes: 256,
          codeEnvRef: {
            kind: 'skill',
            id: SKILL_ID.toString(),
            storage_session_id: 'session-cached',
            file_id: 'file-cached',
            version: SKILL_VERSION,
          },
        },
      ],
      getStrategyFunctions,
      batchUploadCodeEnvFiles,
      getSessionInfo: jest.fn().mockResolvedValue('2026-05-06T00:00:00Z'),
      checkIfActive: jest.fn().mockReturnValue(true),
    });

    await expect(primeSkillFiles(deps)).rejects.toMatchObject({
      code: 'content_filter_block',
      body: { source: 'file', field: 'name' },
    });
    expect(getStrategyFunctions).not.toHaveBeenCalled();
    expect(batchUploadCodeEnvFiles).not.toHaveBeenCalled();
  });

  it('re-inspects bundled text created before a skills policy is enabled', async () => {
    const batchUploadCodeEnvFiles = jest.fn();
    const deps = makeSkillFilesDeps({
      req: {
        user: { id: 'user-1' },
        config: {
          filters: {
            skills: {
              pii: {
                fields: ['file_text'],
                starterPatterns: ['sk_prefix'],
              },
            },
          },
        },
      } as unknown as PrimeSkillFilesParams['req'],
      skillFiles: [
        {
          relativePath: 'references/style.md',
          filename: 'style.md',
          filepath: '/storage/brand-guidelines/references/style.md',
          source: 's3',
          bytes: 24,
          codeEnvRef: {
            kind: 'skill',
            id: SKILL_ID.toString(),
            storage_session_id: 'session-cached',
            file_id: 'file-cached',
            version: SKILL_VERSION,
          },
        },
      ],
      getStrategyFunctions: jest.fn().mockReturnValue({
        getDownloadStream: jest
          .fn()
          .mockResolvedValue(Readable.from(Buffer.from('historical sk-private-value'))),
      }),
      batchUploadCodeEnvFiles,
      getSessionInfo: jest.fn().mockResolvedValue('2026-05-06T00:00:00Z'),
      checkIfActive: jest.fn().mockReturnValue(true),
    });

    await expect(primeSkillFiles(deps)).rejects.toMatchObject({
      code: 'content_filter_block',
      body: { source: 'skill', field: 'file_text' },
    });
    expect(batchUploadCodeEnvFiles).not.toHaveBeenCalled();
  });

  it('classifies decoded bundled text as extracted file text', async () => {
    const batchUploadCodeEnvFiles = jest.fn();
    const deps = makeSkillFilesDeps({
      req: {
        user: { id: 'user-1' },
        config: {
          filters: {
            files: {
              pii: {
                fields: ['extracted_text'],
                starterPatterns: ['sk_prefix'],
              },
            },
          },
        },
      } as PrimeSkillFilesParams['req'],
      skillFiles: [
        {
          relativePath: 'references/style.md',
          filename: 'style.md',
          filepath: '/storage/brand-guidelines/references/style.md',
          source: 's3',
          bytes: 24,
        },
      ],
      getStrategyFunctions: jest.fn().mockReturnValue({
        getDownloadStream: jest
          .fn()
          .mockResolvedValue(Readable.from(Buffer.from('historical sk-private-value'))),
      }),
      batchUploadCodeEnvFiles,
    });

    await expect(primeSkillFiles(deps)).rejects.toMatchObject({
      code: 'content_filter_block',
      body: { source: 'file', field: 'extracted_text' },
    });
    expect(batchUploadCodeEnvFiles).not.toHaveBeenCalled();
  });

  it('blocks opaque bundled files before upload when fail-close is enabled', async () => {
    const batchUploadCodeEnvFiles = jest.fn();
    const deps = makeSkillFilesDeps({
      req: {
        user: { id: 'user-1' },
        config: {
          filters: {
            files: {
              pii: {
                fields: ['content'],
                starterPatterns: ['sk_prefix'],
                uninspectable: 'block',
              },
            },
          },
        },
      } as PrimeSkillFilesParams['req'],
      skillFiles: [
        {
          relativePath: 'references/archive.bin',
          filename: 'archive.bin',
          filepath: '/storage/brand-guidelines/references/archive.bin',
          source: 's3',
          bytes: 3,
        },
      ],
      getStrategyFunctions: jest.fn().mockReturnValue({
        getDownloadStream: jest.fn().mockResolvedValue(Readable.from(Buffer.from([0, 255, 1]))),
      }),
      batchUploadCodeEnvFiles,
    });

    await expect(primeSkillFiles(deps)).rejects.toMatchObject({
      code: 'content_filter_uninspectable',
      body: { source: 'file', field: 'content' },
    });
    expect(batchUploadCodeEnvFiles).not.toHaveBeenCalled();
  });

  it('fails closed for binary bundles when extracted text must be inspectable', async () => {
    const batchUploadCodeEnvFiles = jest.fn();
    const deps = makeSkillFilesDeps({
      req: {
        user: { id: 'user-1' },
        config: {
          filters: {
            files: {
              pii: {
                fields: ['extracted_text'],
                starterPatterns: ['sk_prefix'],
                uninspectable: 'block',
              },
            },
          },
        },
      } as PrimeSkillFilesParams['req'],
      skillFiles: [
        {
          relativePath: 'references/archive.bin',
          filename: 'archive.bin',
          filepath: '/storage/brand-guidelines/references/archive.bin',
          source: 's3',
          bytes: 3,
        },
      ],
      getStrategyFunctions: jest.fn().mockReturnValue({
        getDownloadStream: jest.fn().mockResolvedValue(Readable.from(Buffer.from([0, 255, 1]))),
      }),
      batchUploadCodeEnvFiles,
    });

    await expect(primeSkillFiles(deps)).rejects.toMatchObject({
      code: 'content_filter_uninspectable',
      body: { source: 'file', field: 'extracted_text' },
    });
    expect(batchUploadCodeEnvFiles).not.toHaveBeenCalled();
  });

  it('fails closed for oversized bundles when extracted text must be inspectable', async () => {
    const getStrategyFunctions = jest.fn();
    const batchUploadCodeEnvFiles = jest.fn();
    const deps = makeSkillFilesDeps({
      req: {
        user: { id: 'user-1' },
        config: {
          filters: {
            files: {
              pii: {
                fields: ['extracted_text'],
                starterPatterns: ['sk_prefix'],
                uninspectable: 'block',
              },
            },
          },
        },
      } as PrimeSkillFilesParams['req'],
      skillFiles: [
        {
          relativePath: 'references/archive.txt',
          filename: 'archive.txt',
          filepath: '/storage/brand-guidelines/references/archive.txt',
          source: 's3',
          bytes: 10 * 1024 * 1024 + 1,
        },
      ],
      getStrategyFunctions,
      batchUploadCodeEnvFiles,
    });

    await expect(primeSkillFiles(deps)).rejects.toMatchObject({
      code: 'content_filter_uninspectable',
      body: { source: 'file', field: 'extracted_text' },
    });
    expect(getStrategyFunctions).not.toHaveBeenCalled();
    expect(batchUploadCodeEnvFiles).not.toHaveBeenCalled();
  });

  it('fails closed for oversized bundles selected by the skill file_text policy', async () => {
    const getStrategyFunctions = jest.fn();
    const batchUploadCodeEnvFiles = jest.fn();
    const deps = makeSkillFilesDeps({
      req: {
        user: { id: 'user-1' },
        config: {
          filters: {
            skills: {
              pii: {
                fields: ['file_text'],
                starterPatterns: ['sk_prefix'],
              },
            },
          },
        },
      } as PrimeSkillFilesParams['req'],
      skillFiles: [
        {
          relativePath: 'references/oversized.txt',
          filename: 'oversized.txt',
          filepath: '/storage/brand-guidelines/references/oversized.txt',
          source: 's3',
          bytes: 10 * 1024 * 1024 + 1,
        },
      ],
      getStrategyFunctions,
      batchUploadCodeEnvFiles,
    });

    await expect(primeSkillFiles(deps)).rejects.toMatchObject({
      code: 'content_filter_uninspectable',
      body: { source: 'file', field: 'content' },
    });
    expect(getStrategyFunctions).not.toHaveBeenCalled();
    expect(batchUploadCodeEnvFiles).not.toHaveBeenCalled();
  });

  it('fails closed when a selected skill file_text bundle cannot be downloaded', async () => {
    const batchUploadCodeEnvFiles = jest.fn();
    const deps = makeSkillFilesDeps({
      req: {
        user: { id: 'user-1' },
        config: {
          filters: {
            skills: {
              pii: {
                fields: ['file_text'],
                starterPatterns: ['sk_prefix'],
              },
            },
            files: {
              pii: {
                fields: ['content'],
                starterPatterns: ['sk_prefix'],
                uninspectable: 'allow',
              },
            },
          },
        },
      } as unknown as PrimeSkillFilesParams['req'],
      skillFiles: [
        {
          relativePath: 'references/unavailable.txt',
          filename: 'unavailable.txt',
          filepath: '/storage/brand-guidelines/references/unavailable.txt',
          source: 's3',
          bytes: 256,
        },
      ],
      getStrategyFunctions: jest.fn().mockReturnValue({
        getDownloadStream: jest.fn().mockRejectedValue(new Error('storage unavailable')),
      }),
      batchUploadCodeEnvFiles,
    });

    await expect(primeSkillFiles(deps)).rejects.toMatchObject({
      code: 'content_filter_uninspectable',
      body: { source: 'file', field: 'content' },
    });
    expect(batchUploadCodeEnvFiles).not.toHaveBeenCalled();
  });

  it('fails closed for binary bundles selected by the skill file_text policy', async () => {
    const batchUploadCodeEnvFiles = jest.fn();
    const deps = makeSkillFilesDeps({
      req: {
        user: { id: 'user-1' },
        config: {
          filters: {
            skills: {
              pii: {
                fields: ['file_text'],
                starterPatterns: ['sk_prefix'],
              },
            },
            files: {
              pii: {
                fields: ['content'],
                starterPatterns: ['sk_prefix'],
                uninspectable: 'allow',
              },
            },
          },
        },
      } as PrimeSkillFilesParams['req'],
      skillFiles: [
        {
          relativePath: 'references/archive.bin',
          filename: 'archive.bin',
          filepath: '/storage/brand-guidelines/references/archive.bin',
          source: 's3',
          bytes: 3,
        },
      ],
      getStrategyFunctions: jest.fn().mockReturnValue({
        getDownloadStream: jest.fn().mockResolvedValue(Readable.from(Buffer.from([0, 255, 1]))),
      }),
      batchUploadCodeEnvFiles,
    });

    await expect(primeSkillFiles(deps)).rejects.toMatchObject({
      code: 'content_filter_uninspectable',
      body: { source: 'file', field: 'content' },
    });
    expect(batchUploadCodeEnvFiles).not.toHaveBeenCalled();
  });

  it('does not reuse an active cached ref when selected skill file_text is unavailable', async () => {
    const getSessionInfo = jest.fn().mockResolvedValue('2026-05-06T00:00:00Z');
    const batchUploadCodeEnvFiles = jest.fn();
    const deps = makeSkillFilesDeps({
      req: {
        user: { id: 'user-1' },
        config: {
          filters: {
            skills: {
              pii: {
                fields: ['file_text'],
                starterPatterns: ['sk_prefix'],
              },
            },
          },
        },
      } as PrimeSkillFilesParams['req'],
      skillFiles: [
        {
          relativePath: 'references/unavailable.txt',
          filename: 'unavailable.txt',
          filepath: '/storage/brand-guidelines/references/unavailable.txt',
          source: 's3',
          bytes: 256,
          codeEnvRef: {
            kind: 'skill',
            id: SKILL_ID.toString(),
            storage_session_id: 'session-cached',
            file_id: 'file-cached',
            version: SKILL_VERSION,
          },
        },
      ],
      getStrategyFunctions: jest.fn().mockReturnValue({}),
      batchUploadCodeEnvFiles,
      getSessionInfo,
      checkIfActive: jest.fn().mockReturnValue(true),
    });

    await expect(primeSkillFiles(deps)).rejects.toMatchObject({
      code: 'content_filter_uninspectable',
      body: { source: 'file', field: 'content' },
    });
    expect(getSessionInfo).not.toHaveBeenCalled();
    expect(batchUploadCodeEnvFiles).not.toHaveBeenCalled();
  });

  it('retains explicit allow behavior for opaque bundled files', async () => {
    const batchUploadCodeEnvFiles = jest.fn().mockResolvedValue({
      storage_session_id: 'session-allowed',
      files: [
        {
          fileId: 'file-allowed',
          filename: 'skills/brand-guidelines/references/archive.bin',
        },
        {
          fileId: 'file-skillmd',
          filename: 'skills/brand-guidelines/SKILL.md',
        },
      ],
    });
    const deps = makeSkillFilesDeps({
      req: {
        user: { id: 'user-1', tenantId: 'tenant-1' },
        config: {
          filters: {
            files: {
              pii: {
                fields: ['content'],
                starterPatterns: ['sk_prefix'],
                uninspectable: 'allow',
              },
            },
          },
        },
      } as unknown as PrimeSkillFilesParams['req'],
      skillFiles: [
        {
          relativePath: 'references/archive.bin',
          filename: 'archive.bin',
          filepath: '/storage/brand-guidelines/references/archive.bin',
          source: 's3',
          bytes: 3,
        },
      ],
      getStrategyFunctions: jest.fn().mockReturnValue({
        getDownloadStream: jest.fn().mockResolvedValue(Readable.from(Buffer.from([0, 255, 1]))),
      }),
      batchUploadCodeEnvFiles,
    });

    await expect(primeSkillFiles(deps)).resolves.toMatchObject({
      storage_session_id: 'session-allowed',
      files: [{ id: 'file-allowed' }],
    });
    expect(batchUploadCodeEnvFiles).toHaveBeenCalledTimes(1);
  });
});

/* Codeapi's upload limiter defaults to 30 requests per user per 5 minutes,
 * and a workflow with many cold skills used to fan out one unbounded batch
 * upload per skill. The suite below locks the three mitigations: process-
 * wide upload slots, single-flight per (skill, version), and a single
 * Retry-After-honoring retry on 429. */
describe('primeSkillFiles — upload rate-limit resilience', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  const flush = () => new Promise((resolve) => setImmediate(resolve));

  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function styleFileRecord() {
    return {
      relativePath: 'references/style.md',
      filename: 'style.md',
      filepath: '/storage/brand-guidelines/references/style.md',
      source: 's3',
      bytes: 256,
    };
  }

  function uploadResult(skillName = 'brand-guidelines') {
    return {
      storage_session_id: `session-${skillName}`,
      files: [
        { fileId: `file-${skillName}`, filename: `skills/${skillName}/references/style.md` },
        { fileId: `skillmd-${skillName}`, filename: `skills/${skillName}/SKILL.md` },
      ],
    };
  }

  function rateLimit429(retryAfter: string) {
    const error = new Error('Request failed with status code 429') as Error & {
      isAxiosError: boolean;
      response: { status: number; headers: Record<string, string> };
    };
    error.isAxiosError = true;
    error.response = { status: 429, headers: { 'retry-after': retryAfter } };
    return error;
  }

  it('single-flights concurrent primes of the same skill+version, clearing the flight on settle', async () => {
    const gate = deferred<ReturnType<typeof uploadResult>>();
    const batchUploadCodeEnvFiles = jest.fn().mockReturnValue(gate.promise);

    const first = primeSkillFiles(
      makeSkillFilesDeps({ skillFiles: [styleFileRecord()], batchUploadCodeEnvFiles }),
    );
    const second = primeSkillFiles(
      makeSkillFilesDeps({ skillFiles: [styleFileRecord()], batchUploadCodeEnvFiles }),
    );
    await flush();
    expect(batchUploadCodeEnvFiles).toHaveBeenCalledTimes(1);

    gate.resolve(uploadResult());
    const [firstResult, secondResult] = await Promise.all([first, second]);
    /* Joiners share the leader's result object, not a re-upload. */
    expect(firstResult).toBe(secondResult);
    expect(firstResult?.files).toHaveLength(1);

    await primeSkillFiles(
      makeSkillFilesDeps({ skillFiles: [styleFileRecord()], batchUploadCodeEnvFiles }),
    );
    expect(batchUploadCodeEnvFiles).toHaveBeenCalledTimes(2);
  });

  it('primes different versions of the same skill independently', async () => {
    const batchUploadCodeEnvFiles = jest.fn().mockResolvedValue(uploadResult());
    await Promise.all([
      primeSkillFiles(
        makeSkillFilesDeps({ skillFiles: [styleFileRecord()], batchUploadCodeEnvFiles }),
      ),
      primeSkillFiles(
        makeSkillFilesDeps({
          skill: {
            _id: SKILL_ID,
            name: 'brand-guidelines',
            body: 'skill body',
            version: SKILL_VERSION + 1,
          },
          skillFiles: [styleFileRecord()],
          batchUploadCodeEnvFiles,
        }),
      ),
    ]);
    expect(batchUploadCodeEnvFiles).toHaveBeenCalledTimes(2);
  });

  it('retries once on 429 within the Retry-After cap, re-acquiring streams per attempt', async () => {
    const getDownloadStream = jest.fn(async () => Readable.from(Buffer.from('')));
    const batchUploadCodeEnvFiles = jest
      .fn()
      .mockRejectedValueOnce(rateLimit429('0'))
      .mockResolvedValueOnce(uploadResult());

    const result = await primeSkillFiles(
      makeSkillFilesDeps({
        skillFiles: [styleFileRecord()],
        batchUploadCodeEnvFiles,
        getStrategyFunctions: jest.fn().mockReturnValue({ getDownloadStream }),
      }),
    );

    expect(batchUploadCodeEnvFiles).toHaveBeenCalledTimes(2);
    /* A consumed stream cannot be replayed — each attempt opens fresh ones. */
    expect(getDownloadStream).toHaveBeenCalledTimes(2);
    expect(result?.files).toHaveLength(1);
  });

  it('does not retry when Retry-After exceeds the cap', async () => {
    const batchUploadCodeEnvFiles = jest.fn().mockRejectedValue(rateLimit429('300'));
    const result = await primeSkillFiles(
      makeSkillFilesDeps({ skillFiles: [styleFileRecord()], batchUploadCodeEnvFiles }),
    );
    expect(batchUploadCodeEnvFiles).toHaveBeenCalledTimes(1);
    expect(result).toBeNull();
  });

  it('does not retry non-429 failures', async () => {
    const batchUploadCodeEnvFiles = jest.fn().mockRejectedValue(new Error('boom'));
    const result = await primeSkillFiles(
      makeSkillFilesDeps({ skillFiles: [styleFileRecord()], batchUploadCodeEnvFiles }),
    );
    expect(batchUploadCodeEnvFiles).toHaveBeenCalledTimes(1);
    expect(result).toBeNull();
  });

  it('does not upload a partial skill bundle when stream acquisition is canceled', async () => {
    const controller = new AbortController();
    const batchUploadCodeEnvFiles = jest.fn();
    const acquiredStream = Readable.from(Buffer.from('style'));
    const destroy = jest.spyOn(acquiredStream, 'destroy');
    const getDownloadStream = jest.fn(async () => {
      controller.abort();
      return acquiredStream;
    });

    await expect(
      primeSkillFiles(
        makeSkillFilesDeps({
          signal: controller.signal,
          skillFiles: [styleFileRecord()],
          batchUploadCodeEnvFiles,
          getStrategyFunctions: jest.fn().mockReturnValue({ getDownloadStream }),
        }),
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(getDownloadStream).toHaveBeenCalledWith(expect.anything(), expect.any(String), {
      signal: controller.signal,
    });
    expect(destroy).toHaveBeenCalled();
    expect(batchUploadCodeEnvFiles).not.toHaveBeenCalled();
  });

  it('does not return a cache hit when cancellation arrives during its liveness check', async () => {
    const controller = new AbortController();
    const batchUploadCodeEnvFiles = jest.fn();
    const getSessionInfo = jest.fn(async () => {
      controller.abort();
      return '2026-05-06T00:00:00Z';
    });
    const cachedFile = {
      ...styleFileRecord(),
      codeEnvRef: {
        kind: 'skill' as const,
        id: SKILL_ID.toString(),
        storage_session_id: 'session-cached',
        file_id: 'file-cached',
        version: SKILL_VERSION,
      },
    };

    await expect(
      primeSkillFiles(
        makeSkillFilesDeps({
          signal: controller.signal,
          skillFiles: [cachedFile],
          batchUploadCodeEnvFiles,
          getSessionInfo,
          checkIfActive: jest.fn().mockReturnValue(true),
        }),
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(getSessionInfo).toHaveBeenCalledWith(
      expect.any(Object),
      expect.any(Object),
      undefined,
      controller.signal,
    );
    expect(batchUploadCodeEnvFiles).not.toHaveBeenCalled();
  });

  it('bounds concurrent batch uploads to 3 application-scoped slots', async () => {
    const gates = Array.from({ length: 5 }, () => deferred<ReturnType<typeof uploadResult>>());
    let uploadIndex = 0;
    const batchUploadCodeEnvFiles = jest
      .fn()
      .mockImplementation(() => gates[uploadIndex++].promise);
    const skillNames = Array.from({ length: 5 }, (_, i) => `skill-${i}`);

    const primes = skillNames.map((name) =>
      primeSkillFiles(
        makeSkillFilesDeps({
          skill: { _id: new Types.ObjectId(), name, body: 'skill body', version: 1 },
          skillFiles: [styleFileRecord()],
          batchUploadCodeEnvFiles,
        }),
      ),
    );

    await flush();
    expect(batchUploadCodeEnvFiles).toHaveBeenCalledTimes(3);

    gates[0].resolve(uploadResult(skillNames[0]));
    await flush();
    expect(batchUploadCodeEnvFiles).toHaveBeenCalledTimes(4);

    for (let i = 1; i < gates.length; i++) {
      gates[i].resolve(uploadResult(skillNames[i]));
    }
    const results = await Promise.all(primes);
    expect(results.every((r) => r !== null)).toBe(true);
  });
});

describe('primeSkillFiles: skills with more files than one request takes', () => {
  const names = Array.from({ length: 210 }, (_, index) => `scripts/${index}.py`);

  function setup(failingRequest?: number) {
    const sizes: number[] = [];
    const persisted: Array<{ relativePath: string; codeEnvRef: CodeEnvRef }> = [];
    const deps = makeSkillFilesDeps({
      skillFiles: names.map((relativePath) => ({
        relativePath,
        filename: relativePath,
        filepath: `/storage/${relativePath}`,
        source: 's3',
        bytes: 5,
      })),
      getStrategyFunctions: jest.fn().mockReturnValue({
        getDownloadStream: jest.fn(async () => Readable.from(Buffer.from('text'))),
      }),
      batchUploadCodeEnvFiles: jest.fn(async ({ files }) => {
        sizes.push(files.length);
        if (sizes.length === failingRequest) {
          throw new Error('upload refused');
        }
        return {
          storage_session_id: `session-${sizes.length}`,
          files: files.map(({ filename }) => ({ fileId: `id:${filename}`, filename })),
        };
      }),
      updateSkillFileCodeEnvIds: jest.fn(async (updates) => {
        persisted.push(...updates);
      }),
    });
    return { deps, sizes, persisted };
  }

  it('uploads them in groups of at most 100, each file with the session that holds it', async () => {
    const { deps, sizes, persisted } = setup();

    const result = await primeSkillFiles(deps);

    expect(sizes).toEqual([100, 100, 11]);
    expect(result?.files.map(({ name }) => name)).toEqual(
      names.map((name) => `skills/brand-guidelines/${name}`),
    );
    expect(result?.files[98].storage_session_id).toBe('session-1');
    expect(result?.files[99].storage_session_id).toBe('session-2');
    expect(persisted.map(({ relativePath }) => relativePath)).toEqual(names);
    expect(persisted[209].codeEnvRef.storage_session_id).toBe('session-3');
  });

  it('counts the skill as not loaded when one group fails, and remembers none of it', async () => {
    const { deps, persisted } = setup(2);

    expect(await primeSkillFiles(deps)).toBeNull();
    expect(persisted).toEqual([]);
  });
});
