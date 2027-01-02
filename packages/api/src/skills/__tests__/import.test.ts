import JSZip from 'jszip';
import { Types } from 'mongoose';
import { FileSources } from 'librechat-data-provider';
import type { AppConfig, ISkill, ISkillFile, CreateSkillResult } from '@librechat/data-schemas';
import type { FiltersConfig } from 'librechat-data-provider';
import type { Response } from 'express';
import type { ImportSkillDeps } from '../import';
import { createImportHandler, parseFrontmatter } from '../import';
import { createSkillDeletionService } from '../deletionService';
import { parseGitHubSkillSource } from '../githubImport';

type ImportRequest = Parameters<ReturnType<typeof createImportHandler>>[0];

interface MockResponse extends Response {
  body?: unknown;
}

interface ImportSummary {
  filesProcessed: number;
  filesSucceeded: number;
  filesFailed: number;
  errors: Array<{ path: string; status: 'ok' | 'error'; error?: string }>;
}

interface ImportFailure {
  error: string;
  message: string;
  failedFiles: Array<{ path: string; reason: string; limitMb?: number }>;
  skillId?: string;
}

function mockAppConfig(filters: FiltersConfig): NonNullable<ImportRequest['config']> {
  return {
    config: {},
    fileStrategy: FileSources.local,
    imageOutputType: 'webp',
    filters,
  };
}

function mockResponse(): MockResponse {
  const res = {} as MockResponse;
  res.status = jest.fn((statusCode: number) => {
    res.statusCode = statusCode;
    return res;
  }) as MockResponse['status'];
  res.json = jest.fn((body: unknown) => {
    res.body = body;
    return res;
  }) as MockResponse['json'];
  return res;
}

function mockImportDeps(limits?: ImportSkillDeps['limits']): ImportSkillDeps {
  const skillId = new Types.ObjectId();
  const skill = {
    _id: skillId,
    name: 'tiny-limit-skill',
    description: 'A skill used by import handler tests.',
  } as ISkill & { _id: Types.ObjectId };
  const skillFile = { _id: new Types.ObjectId() } as ISkillFile & { _id: Types.ObjectId };

  return {
    limits,
    createSkill: jest.fn(async () => ({ skill }) as unknown as CreateSkillResult),
    getSkillById: jest.fn(async () => skill),
    deleteSkill: jest.fn(async () => ({
      deleted: true,
      skillAbsent: true,
      cleanupComplete: true,
      failedCleanupSteps: [],
    })),
    upsertSkillFile: jest.fn(async () => skillFile),
    getSkillFileByPath: jest.fn(async () => null),
    reserveBlob: jest.fn(async (_req, { userId, fileName, tenantId }) => ({
      filepath: '/tmp/imported-file',
      source: 'local',
      writeLocation: { userId, fileName, basePath: 'uploads' as const, tenantId },
    })),
    reserveSkillUploadIntent: jest.fn(async (input) => ({
      ...input,
      skillId: new Types.ObjectId(input.skillId),
      author: new Types.ObjectId(input.author),
      state: 'uploading' as const,
    })),
    transitionSkillUploadIntent: jest.fn(async () => true),
    saveBuffer: jest.fn(async () => ({ filepath: '/tmp/imported-file', source: 'local' })),
    deleteFile: jest.fn(async () => undefined),
    grantPermission: jest.fn(async () => undefined),
  };
}

function mockZipRequest(buffer: Buffer, config?: ImportRequest['config']): ImportRequest {
  return {
    config,
    user: {
      id: 'user-1',
      _id: new Types.ObjectId(),
      username: 'tester',
    },
    file: {
      originalname: 'tiny-limit-skill.skill',
      buffer,
    },
  } as unknown as ImportRequest;
}

function mockMarkdownRequest(
  content: string,
  originalname = 'bad-frontmatter.md',
  config?: ImportRequest['config'],
): ImportRequest {
  return {
    config,
    user: {
      id: 'user-1',
      _id: new Types.ObjectId(),
      username: 'tester',
    },
    file: {
      originalname,
      buffer: Buffer.from(content),
    },
  } as unknown as ImportRequest;
}

function deeplyNestedFrontmatterMarkdown(marker: string): string {
  const nestedFrontmatter = Array.from(
    { length: 80 },
    (_, index) => `${'  '.repeat(index + 1)}level_${index}:`,
  );
  nestedFrontmatter.push(`${'  '.repeat(81)}value: ${marker}`);
  return [
    '---',
    'name: scoped-skill',
    'description: A field-scoped import regression.',
    'metadata:',
    ...nestedFrontmatter,
    '---',
    'Safe instructions.',
  ].join('\n');
}

function importSummary(body: unknown): ImportSummary {
  return (body as { _importSummary: ImportSummary })._importSummary;
}

function importFailure(body: unknown): ImportFailure {
  return body as ImportFailure;
}

async function zipWithAdditionalFiles(fileCount: number, fileBytes: number): Promise<Buffer> {
  const zip = new JSZip();
  zip.file(
    'SKILL.md',
    [
      '---',
      'name: tiny-limit-skill',
      'description: A skill used by import handler tests.',
      '---',
      '# Test skill',
    ].join('\n'),
  );
  const content = 'a'.repeat(fileBytes);
  for (let i = 0; i < fileCount; i++) {
    zip.file(`files/${i}.txt`, content);
  }
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

async function zipWithSkillMarkdown(skillMarkdown: string): Promise<Buffer> {
  const zip = new JSZip();
  zip.file('SKILL.md', skillMarkdown);
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

function spyOnZipEntryStreams() {
  const zip = new JSZip();
  zip.file('sample.txt', 'sample');
  const entry = zip.file('sample.txt');
  if (entry == null) {
    throw new Error('Failed to create sample ZIP entry');
  }
  return jest.spyOn(Object.getPrototypeOf(entry), 'nodeStream');
}

function forgeSkillMarkdownDeclaredSize(buffer: Buffer, declaredSize: number): Buffer {
  const forged = Buffer.from(buffer);
  for (let offset = 0; offset <= forged.length - 30; offset++) {
    const signature = forged.readUInt32LE(offset);
    let nameLengthOffset;
    let extraLengthOffset;
    let uncompressedSizeOffset;
    let headerLength;
    if (signature === 0x04034b50) {
      nameLengthOffset = 26;
      extraLengthOffset = 28;
      uncompressedSizeOffset = 22;
      headerLength = 30;
    } else if (signature === 0x02014b50) {
      nameLengthOffset = 28;
      extraLengthOffset = 30;
      uncompressedSizeOffset = 24;
      headerLength = 46;
    } else {
      continue;
    }
    const nameLength = forged.readUInt16LE(offset + nameLengthOffset);
    const extraLength = forged.readUInt16LE(offset + extraLengthOffset);
    const nameStart = offset + headerLength;
    const name = forged.subarray(nameStart, nameStart + nameLength).toString('utf8');
    if (name === 'SKILL.md') {
      forged.writeUInt32LE(declaredSize, offset + uncompressedSizeOffset);
    }
    offset = nameStart + nameLength + extraLength - 1;
  }
  return forged;
}

describe('parseFrontmatter', () => {
  it('extracts name + description from a minimal frontmatter block', () => {
    const raw = `---\nname: demo\ndescription: A demo skill.\n---\n\n# Body`;
    expect(parseFrontmatter(raw)).toEqual({
      name: 'demo',
      description: 'A demo skill.',
      alwaysApply: undefined,
      invalidBooleans: [],
    });
  });

  it('coerces non-string scalar name and description to strings', () => {
    const raw = `---\nname: 123\ndescription: 2024\n---\n\n# Body`;
    expect(parseFrontmatter(raw)).toEqual({
      name: '123',
      description: '2024',
      alwaysApply: undefined,
      invalidBooleans: [],
    });
  });

  it('extracts always-apply: true', () => {
    const raw = `---\nname: legal\ndescription: Legal rules.\nalways-apply: true\n---\n\n# Legal body`;
    expect(parseFrontmatter(raw)).toEqual({
      name: 'legal',
      description: 'Legal rules.',
      alwaysApply: true,
      invalidBooleans: [],
    });
  });

  it('extracts always-apply: false', () => {
    const raw = `---\nname: optional\ndescription: Optional rules.\nalways-apply: false\n---\n\nOptional body`;
    expect(parseFrontmatter(raw)).toEqual({
      name: 'optional',
      description: 'Optional rules.',
      alwaysApply: false,
      invalidBooleans: [],
    });
  });

  it('extracts alwaysApply: true', () => {
    const raw = `---\nname: legal\ndescription: Legal rules.\nalwaysApply: true\n---\n\n# Legal body`;
    expect(parseFrontmatter(raw)).toEqual({
      name: 'legal',
      description: 'Legal rules.',
      alwaysApply: true,
      invalidBooleans: [],
    });
  });

  it('lets always-apply win when both spellings are present', () => {
    const raw = `---\nname: legal\ndescription: Legal rules.\nalways-apply: false\nalwaysApply: true\n---\n\n# Legal body`;
    expect(parseFrontmatter(raw).alwaysApply).toBe(false);
  });

  it('ignores invalid alwaysApply alias when canonical always-apply is valid', () => {
    const raw = `---\nname: legal\ndescription: Legal rules.\nalways-apply: true\nalwaysApply: yes\n---\n\n# Legal body`;
    const result = parseFrontmatter(raw);

    expect(result.alwaysApply).toBe(true);
    expect(result.invalidBooleans).toEqual([]);
  });

  it('ignores invalid alwaysApply alias before a valid canonical always-apply', () => {
    const raw = `---\nname: legal\ndescription: Legal rules.\nalwaysApply: yes\nalways-apply: false\n---\n\n# Legal body`;
    const result = parseFrontmatter(raw);

    expect(result.alwaysApply).toBe(false);
    expect(result.invalidBooleans).toEqual([]);
  });

  it('flags non-boolean always-apply values as invalid (no silent drop)', () => {
    const raw = `---\nname: n\ndescription: d\nalways-apply: yes\n---\n\nbody`;
    const result = parseFrontmatter(raw);
    expect(result.alwaysApply).toBeUndefined();
    expect(result.invalidBooleans).toEqual(['always-apply']);
  });

  it('flags non-boolean alwaysApply values as invalid (no silent drop)', () => {
    const raw = `---\nname: n\ndescription: d\nalwaysApply: yes\n---\n\nbody`;
    const result = parseFrontmatter(raw);
    expect(result.alwaysApply).toBeUndefined();
    expect(result.invalidBooleans).toEqual(['alwaysApply']);
  });

  it('flags legacy YAML boolean aliases as invalid', () => {
    const raw = `---\nname: n\ndescription: d\nalways-apply: on\n---\n\nbody`;
    const result = parseFrontmatter(raw);
    expect(result.alwaysApply).toBeUndefined();
    expect(result.invalidBooleans).toEqual(['always-apply']);
  });

  it.each(['null', '~'])('flags always-apply: %s as invalid', (value) => {
    const raw = `---\nname: n\ndescription: d\nalways-apply: ${value}\n---\n\nbody`;
    const result = parseFrontmatter(raw);
    expect(result.alwaysApply).toBeUndefined();
    expect(result.invalidBooleans).toEqual(['always-apply']);
  });

  it('does not flag always-apply when the key is absent', () => {
    const raw = `---\nname: n\ndescription: d\n---\n\nbody`;
    expect(parseFrontmatter(raw).invalidBooleans).toEqual([]);
  });

  it('does not flag always-apply when the value is an empty string (treated as absent)', () => {
    const raw = `---\nname: n\ndescription: d\nalways-apply:\n---\n\nbody`;
    const result = parseFrontmatter(raw);
    expect(result.alwaysApply).toBeUndefined();
    expect(result.invalidBooleans).toEqual([]);
  });

  it('is case-insensitive on the key but strict on the value', () => {
    const raw = `---\nname: n\ndescription: d\nALWAYS-APPLY: TRUE\n---\n\nbody`;
    expect(parseFrontmatter(raw).alwaysApply).toBe(true);
  });

  it('handles quoted values correctly', () => {
    const raw = `---\nname: "quoted-name"\ndescription: 'quoted desc'\nalways-apply: "true"\n---\n\nbody`;
    expect(parseFrontmatter(raw)).toEqual({
      name: 'quoted-name',
      description: 'quoted desc',
      alwaysApply: true,
      invalidBooleans: [],
    });
  });

  it('returns empty fields when no frontmatter block is present', () => {
    const raw = '# Just a body with no frontmatter';
    expect(parseFrontmatter(raw)).toEqual({
      name: '',
      description: '',
      invalidBooleans: [],
    });
  });

  it('extracts frontmatter after a BOM and leading blank lines', () => {
    const raw = `\uFEFF\n\n---\nname: prologue\ndescription: Has leading whitespace.\n---\n\nbody`;
    expect(parseFrontmatter(raw)).toEqual({
      name: 'prologue',
      description: 'Has leading whitespace.',
      alwaysApply: undefined,
      invalidBooleans: [],
    });
  });

  it('does not treat frontmatter scalar lines that start with --- text as closing fences', () => {
    const raw = `---\nname: marker\ndescription: 'first\n---not a closing fence\nlast'\nalways-apply: false\n---\n\nbody`;
    expect(parseFrontmatter(raw)).toEqual({
      name: 'marker',
      description: 'first ---not a closing fence last',
      alwaysApply: false,
      invalidBooleans: [],
    });
  });

  it('returns empty fields when frontmatter is unterminated', () => {
    const raw = `---\nname: incomplete\n`;
    expect(parseFrontmatter(raw)).toEqual({
      name: '',
      description: '',
      invalidBooleans: [],
    });
  });

  it('returns empty fields when frontmatter YAML is malformed', () => {
    const raw = `---\nname: [\n---\n\nbody`;
    expect(parseFrontmatter(raw)).toEqual(
      expect.objectContaining({
        name: '',
        description: '',
        invalidBooleans: [],
        parseError: expect.any(String),
      }),
    );
  });

  it('rejects case-colliding recognized frontmatter keys', () => {
    const raw = `---\nname: duplicate-case\ndescription: Duplicate key variants.\nallowed-tools:\n  - execute_code\nAllowed-Tools:\n  - web_search\n---\n\nbody`;

    expect(parseFrontmatter(raw)).toEqual(
      expect.objectContaining({
        name: '',
        description: '',
        invalidBooleans: [],
        parseError: expect.stringContaining(
          'Recognized frontmatter keys "allowed-tools" and "Allowed-Tools" both resolve to "allowed-tools"',
        ),
      }),
    );
  });

  it('ignores always-apply appearing outside the frontmatter block', () => {
    const raw = `---\nname: n\ndescription: d\n---\n\nalways-apply: true (but this is in the body)`;
    const result = parseFrontmatter(raw);
    expect(result.alwaysApply).toBeUndefined();
    expect(result.invalidBooleans).toEqual([]);
  });

  it('tolerates a YAML inline comment after the boolean value', () => {
    const raw = `---\nname: commented\ndescription: demo.\nalways-apply: true # auto-prime every turn\n---\n\nbody`;
    const result = parseFrontmatter(raw);
    expect(result.alwaysApply).toBe(true);
    expect(result.invalidBooleans).toEqual([]);
  });

  it('treats a comment-only always-apply value as absent (mid-edit placeholder)', () => {
    const raw = `---\nname: only-comment\ndescription: demo.\nalways-apply: # nothing here yet\n---\n\nbody`;
    const result = parseFrontmatter(raw);
    expect(result.alwaysApply).toBeUndefined();
    expect(result.invalidBooleans).toEqual([]);
  });

  it('flags a typo value as invalid even when followed by a comment', () => {
    const raw = `---\nname: typo\ndescription: demo.\nalways-apply: tru # typo\n---\n\nbody`;
    const result = parseFrontmatter(raw);
    expect(result.alwaysApply).toBeUndefined();
    expect(result.invalidBooleans).toEqual(['always-apply']);
  });

  it('handles a quoted boolean value followed by an inline comment', () => {
    const raw = `---\nname: quoted-comment\ndescription: demo.\nalways-apply: "true" # note\n---\n\nbody`;
    const result = parseFrontmatter(raw);
    expect(result.alwaysApply).toBe(true);
    expect(result.invalidBooleans).toEqual([]);
  });

  it('handles a single-quoted false with an inline comment', () => {
    const raw = `---\nname: single-quote\ndescription: demo.\nalways-apply: 'false' # off\n---\n\nbody`;
    const result = parseFrontmatter(raw);
    expect(result.alwaysApply).toBe(false);
    expect(result.invalidBooleans).toEqual([]);
  });
});

describe('createImportHandler', () => {
  it('streams each additional archive file once when filters are disabled', async () => {
    const deps = mockImportDeps();
    const handler = createImportHandler(deps);
    const buffer = await zipWithAdditionalFiles(3, 128);
    const streamSpy = spyOnZipEntryStreams();
    const res = mockResponse();

    try {
      await handler(mockZipRequest(buffer), res);

      expect(res.status).toHaveBeenCalledWith(201);
      expect(streamSpy).toHaveBeenCalledTimes(4);
      expect(deps.saveBuffer).toHaveBeenCalledTimes(3);
    } finally {
      streamSpy.mockRestore();
    }
  });

  it('uses request-scoped import limits', async () => {
    const buffer = await zipWithAdditionalFiles(0, 0);
    const deps = mockImportDeps(() => ({
      maxZipBytes: buffer.length - 1,
    }));
    const handler = createImportHandler(deps);
    const res = mockResponse();

    await handler(mockZipRequest(buffer), res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.body).toEqual(
      expect.objectContaining({
        error: expect.stringContaining('File too large'),
      }),
    );
  });

  it('reports zero failed files when every archive entry persists', async () => {
    const deps = mockImportDeps();
    const handler = createImportHandler(deps);
    const buffer = await zipWithAdditionalFiles(2, 128);
    const res = mockResponse();

    await handler(mockZipRequest(buffer), res);

    expect(res.status).toHaveBeenCalledWith(201);
    const summary = importSummary(res.body);
    expect(summary.filesProcessed).toBe(2);
    expect(summary.filesSucceeded).toBe(2);
    expect(summary.filesFailed).toBe(0);
    expect(summary.errors).toEqual([]);
    expect(deps.deleteSkill).not.toHaveBeenCalled();
  });

  it('counts rejected oversized zip entries toward the cumulative decompressed limit', async () => {
    const kib = 1024;
    const deps = mockImportDeps({
      maxZipBytes: 1024 * kib,
      maxEntries: 10,
      maxSingleFileBytes: 10 * kib,
      maxDecompressedBytes: 32 * kib,
    });
    const handler = createImportHandler(deps);
    const buffer = await zipWithAdditionalFiles(4, 11 * kib);
    const res = mockResponse();

    await handler(mockZipRequest(buffer), res);

    expect(res.status).toHaveBeenCalledWith(422);
    const failure = importFailure(res.body);
    expect(failure.error).toBe('skill_import_incomplete');
    /** All four bundled files are reported, including the one the scan never
     *  reached once the cumulative budget was exhausted. */
    expect(failure.failedFiles).toHaveLength(4);
    expect(failure.failedFiles.map((entry) => entry.path)).toEqual([
      'files/0.txt',
      'files/1.txt',
      'files/2.txt',
      'files/3.txt',
    ]);
    expect(failure.message).toContain('4 of 4');
    expect(deps.deleteSkill).toHaveBeenCalledTimes(1);
  });

  it('reports unprocessed archive entries once the decompression budget is exhausted', async () => {
    const kib = 1024;
    const deps = mockImportDeps({
      maxZipBytes: 1024 * kib,
      maxEntries: 10,
      maxSingleFileBytes: 8 * kib,
      maxDecompressedBytes: 12 * kib,
    });
    const handler = createImportHandler(deps);
    /** The first entry fits the per-file limit and consumes most of the budget,
     *  so the second exhausts it and the third is never attempted. */
    const buffer = await zipWithAdditionalFiles(3, 7 * kib);
    const res = mockResponse();

    await handler(mockZipRequest(buffer), res);

    expect(res.status).toHaveBeenCalledWith(422);
    const failure = importFailure(res.body);
    expect(failure.failedFiles).toEqual([
      { path: 'files/1.txt', reason: 'archive_too_large', limitMb: 0.01 },
      { path: 'files/2.txt', reason: 'archive_too_large', limitMb: 0.01 },
    ]);
    expect(deps.deleteSkill).toHaveBeenCalledTimes(1);
  });

  it('reports a size-limit rejection as a code with the limit, not a server message', async () => {
    const kib = 1024;
    const deps = mockImportDeps({
      maxZipBytes: 1024 * kib,
      maxEntries: 10,
      maxSingleFileBytes: 1024 * kib,
      maxDecompressedBytes: 4096 * kib,
    });
    const handler = createImportHandler(deps);
    const buffer = await zipWithAdditionalFiles(1, 1025 * kib);
    const res = mockResponse();

    await handler(mockZipRequest(buffer), res);

    expect(res.status).toHaveBeenCalledWith(422);
    const failure = importFailure(res.body);
    expect(failure.failedFiles).toEqual([
      { path: 'files/0.txt', reason: 'file_too_large', limitMb: 1 },
    ]);
  });

  it('leaves stored blobs in place and reports 500 when the skill cannot be deleted', async () => {
    const deps = mockImportDeps();
    deps.deleteSkill = jest.fn(async () => {
      throw new Error('replica set stepped down');
    }) as ImportSkillDeps['deleteSkill'];
    deps.deleteFile = jest.fn(async () => undefined);
    const upsert = jest
      .fn()
      .mockResolvedValueOnce({ _id: new Types.ObjectId() })
      .mockRejectedValueOnce(new Error('write conflict'));
    deps.upsertSkillFile = upsert as unknown as ImportSkillDeps['upsertSkillFile'];
    const handler = createImportHandler(deps);
    const buffer = await zipWithAdditionalFiles(2, 64);
    const res = mockResponse();

    await handler(mockZipRequest(buffer), res);

    expect(res.status).toHaveBeenCalledWith(500);
    const failure = importFailure(res.body);
    expect(failure.error).toBe('skill_import_rollback_failed');
    expect(failure.skillId).toBeDefined();
    expect(failure.failedFiles).toEqual([{ path: 'files/1.txt', reason: 'persistence_failed' }]);
    /** Only the inline cleanup for the row that failed runs. The blob whose row
     *  survived stays, because SkillFile rows may still reference it and a
     *  visible skill with missing files is worse than unreferenced storage. */
    expect(deps.deleteFile).toHaveBeenCalledTimes(1);
    expect(deps.deleteFile).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ filepath: '/tmp/imported-0' }),
    );
  });

  it('retains an orphan intent after immediate cleanup fails', async () => {
    const deps = mockImportDeps();
    deps.deleteSkill = jest.fn(async () => ({
      deleted: true,
      skillAbsent: true,
      cleanupComplete: false,
      failedCleanupSteps: ['skill_files'],
    })) as ImportSkillDeps['deleteSkill'];
    deps.deleteFile = jest
      .fn()
      .mockRejectedValueOnce(new Error('storage unavailable'))
      .mockResolvedValueOnce(undefined) as ImportSkillDeps['deleteFile'];
    deps.upsertSkillFile = jest
      .fn()
      .mockRejectedValueOnce(
        new Error('write conflict'),
      ) as unknown as ImportSkillDeps['upsertSkillFile'];
    const handler = createImportHandler(deps);
    const res = mockResponse();

    await handler(mockZipRequest(await zipWithAdditionalFiles(1, 64)), res);

    expect(deps.deleteSkill).toHaveBeenCalledTimes(2);
    expect(deps.deleteFile).toHaveBeenCalledTimes(1);
    expect(res.status).toHaveBeenCalledWith(500);
    expect(importFailure(res.body).error).toBe('skill_import_cleanup_incomplete');
  });

  it('retries dependent cleanup after owner permission setup fails', async () => {
    const deps = mockImportDeps();
    deps.grantPermission = jest.fn(async () => {
      throw new Error('permission unavailable');
    });
    deps.deleteSkill = jest
      .fn()
      .mockResolvedValueOnce({
        deleted: true,
        skillAbsent: true,
        cleanupComplete: false,
        failedCleanupSteps: ['permissions'],
      })
      .mockResolvedValueOnce({
        deleted: false,
        skillAbsent: true,
        cleanupComplete: true,
        failedCleanupSteps: [],
      }) as ImportSkillDeps['deleteSkill'];
    const handler = createImportHandler(deps);
    const res = mockResponse();

    await handler(
      mockMarkdownRequest(
        '---\nname: permission-failure\ndescription: Permission rollback test\n---\n# Test',
      ),
      res,
    );

    expect(deps.deleteSkill).toHaveBeenCalledTimes(2);
    expect(res.status).toHaveBeenCalledWith(500);
  });

  it('retries idempotent database cleanup before deleting stored blobs', async () => {
    const deps = mockImportDeps();
    deps.deleteSkill = jest
      .fn()
      .mockResolvedValueOnce({
        deleted: true,
        skillAbsent: true,
        cleanupComplete: false,
        failedCleanupSteps: ['skill_files'],
      })
      .mockResolvedValueOnce({
        deleted: false,
        skillAbsent: true,
        cleanupComplete: true,
        failedCleanupSteps: [],
      }) as ImportSkillDeps['deleteSkill'];
    deps.deleteFile = jest.fn(async () => undefined);
    deps.upsertSkillFile = jest
      .fn()
      .mockResolvedValueOnce({ _id: new Types.ObjectId() })
      .mockRejectedValueOnce(
        new Error('write conflict'),
      ) as unknown as ImportSkillDeps['upsertSkillFile'];
    const handler = createImportHandler(deps);
    const res = mockResponse();

    await handler(mockZipRequest(await zipWithAdditionalFiles(2, 64)), res);

    expect(deps.deleteSkill).toHaveBeenCalledTimes(2);
    expect(res.status).toHaveBeenCalledWith(422);
    expect(importFailure(res.body).error).toBe('skill_import_incomplete');
  });

  it('reports incomplete cleanup when a persisted blob cannot be deleted', async () => {
    const deps = mockImportDeps();
    deps.deleteFile = jest.fn(async (_req, file) => {
      if (file.filepath === '/tmp/imported-file') {
        throw new Error('storage unavailable');
      }
    });
    deps.upsertSkillFile = jest
      .fn()
      .mockResolvedValueOnce({ _id: new Types.ObjectId() })
      .mockRejectedValueOnce(
        new Error('write conflict'),
      ) as unknown as ImportSkillDeps['upsertSkillFile'];
    const handler = createImportHandler(deps);
    const res = mockResponse();

    await handler(mockZipRequest(await zipWithAdditionalFiles(2, 64)), res);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(importFailure(res.body).error).toBe('skill_import_cleanup_incomplete');
  });

  it('deletes unreferenced blobs while reporting incomplete non-file cleanup', async () => {
    const deps = mockImportDeps();
    deps.deleteSkill = jest.fn(async () => ({
      deleted: true,
      skillAbsent: true,
      cleanupComplete: false,
      failedCleanupSteps: ['permissions'],
    })) as ImportSkillDeps['deleteSkill'];
    deps.deleteFile = jest.fn(async () => undefined);
    deps.upsertSkillFile = jest
      .fn()
      .mockResolvedValueOnce({ _id: new Types.ObjectId() })
      .mockRejectedValueOnce(
        new Error('write conflict'),
      ) as unknown as ImportSkillDeps['upsertSkillFile'];
    const handler = createImportHandler(deps);
    const res = mockResponse();

    await handler(mockZipRequest(await zipWithAdditionalFiles(2, 64)), res);

    expect(deps.deleteSkill).toHaveBeenCalledTimes(2);
    expect(deps.deleteFile).toHaveBeenCalledTimes(2);
    expect(res.status).toHaveBeenCalledWith(500);
    expect(importFailure(res.body).error).toBe('skill_import_cleanup_incomplete');
  });

  it('preserves successful cleanup steps across alternating rollback failures', async () => {
    const deps = mockImportDeps();
    deps.deleteSkill = jest
      .fn()
      .mockResolvedValueOnce({
        deleted: true,
        skillAbsent: true,
        cleanupComplete: false,
        failedCleanupSteps: ['permissions'],
      })
      .mockResolvedValueOnce({
        deleted: false,
        skillAbsent: true,
        cleanupComplete: false,
        failedCleanupSteps: ['skill_files'],
      }) as ImportSkillDeps['deleteSkill'];
    deps.deleteFile = jest.fn(async () => undefined);
    deps.upsertSkillFile = jest
      .fn()
      .mockResolvedValueOnce({ _id: new Types.ObjectId() })
      .mockRejectedValueOnce(
        new Error('write conflict'),
      ) as unknown as ImportSkillDeps['upsertSkillFile'];
    const handler = createImportHandler(deps);
    const res = mockResponse();

    await handler(mockZipRequest(await zipWithAdditionalFiles(2, 64)), res);

    expect(deps.deleteFile).toHaveBeenCalledTimes(2);
    expect(res.status).toHaveBeenCalledWith(422);
    expect(importFailure(res.body).error).toBe('skill_import_incomplete');
  });

  it('rolls back the skill and its stored blobs when one archive file fails', async () => {
    const deps = mockImportDeps();
    let savedFiles = 0;
    let reservedFiles = 0;
    deps.reserveBlob = jest.fn(async (_req, { userId, fileName, tenantId }) => ({
      filepath: `/tmp/imported-${reservedFiles++}`,
      source: 'local',
      writeLocation: { userId, fileName, basePath: 'uploads' as const, tenantId },
    }));
    deps.saveBuffer = jest.fn(async () => ({
      filepath: `/tmp/imported-${savedFiles++}`,
      source: 'local',
      storageKey: `key-${savedFiles}`,
      storageRegion: 'us-east-1',
    })) as ImportSkillDeps['saveBuffer'];
    deps.deleteFile = jest.fn(async () => undefined);
    const upsert = jest
      .fn()
      .mockResolvedValueOnce({ _id: new Types.ObjectId() })
      .mockRejectedValueOnce(new Error('write conflict'));
    deps.upsertSkillFile = upsert as unknown as ImportSkillDeps['upsertSkillFile'];
    const handler = createImportHandler(deps);
    const buffer = await zipWithAdditionalFiles(2, 64);
    const res = mockResponse();

    await handler(mockZipRequest(buffer), res);

    expect(res.status).toHaveBeenCalledWith(422);
    const failure = importFailure(res.body);
    expect(failure.error).toBe('skill_import_incomplete');
    expect(failure.failedFiles).toEqual([{ path: 'files/1.txt', reason: 'persistence_failed' }]);
    expect(deps.deleteSkill).toHaveBeenCalledTimes(1);
    /** The blob whose row failed is cleaned up inline; the rollback removes the
     *  one that did persist, so both writes are undone. */
    expect(deps.deleteFile).toHaveBeenCalledTimes(2);
    expect(deps.deleteFile).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ filepath: '/tmp/imported-0' }),
    );
    expect(res.body).not.toHaveProperty('_importSummary');
  });

  it('does not delete persisted blobs twice when durable skill deletion owns storage cleanup', async () => {
    const deps = mockImportDeps();
    let savedFiles = 0;
    let reservedFiles = 0;
    deps.reserveBlob = jest.fn(async (_req, { userId, fileName, tenantId }) => ({
      filepath: `/tmp/imported-${reservedFiles++}`,
      source: 'local',
      writeLocation: { userId, fileName, basePath: 'uploads' as const, tenantId },
    }));
    deps.saveBuffer = jest.fn(async () => ({
      filepath: `/tmp/imported-${savedFiles++}`,
      source: 'local',
    })) as ImportSkillDeps['saveBuffer'];
    deps.upsertSkillFile = jest
      .fn()
      .mockResolvedValueOnce({ _id: new Types.ObjectId() })
      .mockRejectedValueOnce(
        new Error('write conflict'),
      ) as unknown as ImportSkillDeps['upsertSkillFile'];
    deps.deleteSkill = jest.fn(async () => ({
      deleted: true,
      skillAbsent: true,
      cleanupComplete: true,
      failedCleanupSteps: [],
      blobCleanupManaged: true,
    }));
    deps.deleteFile = jest.fn(async () => undefined);
    const handler = createImportHandler(deps);
    const res = mockResponse();

    await handler(mockZipRequest(await zipWithAdditionalFiles(2, 64)), res);

    expect(deps.deleteSkill).toHaveBeenCalledTimes(1);
    // The failed, rowless upload is cleaned inline; the durable worker owns the first file.
    expect(deps.deleteFile).toHaveBeenCalledTimes(1);
    expect(deps.deleteFile).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ filepath: '/tmp/imported-0' }),
    );
  });

  it('rolls back an archive whose entry path is unsafe instead of importing it partially', async () => {
    const deps = mockImportDeps();
    deps.deleteFile = jest.fn(async () => undefined);
    const handler = createImportHandler(deps);
    const zip = new JSZip();
    zip.file(
      'SKILL.md',
      [
        '---',
        'name: tiny-limit-skill',
        'description: A skill used by import handler tests.',
        '---',
        '# Test skill',
      ].join('\n'),
    );
    zip.file('queries.sql', 'select 1;');
    zip.file('references/region mapping.md', '# regions');
    const buffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    const res = mockResponse();

    await handler(mockZipRequest(buffer), res);

    expect(res.status).toHaveBeenCalledWith(422);
    const failure = importFailure(res.body);
    expect(failure.failedFiles).toEqual([
      { path: 'references/region mapping.md', reason: 'invalid_path' },
    ]);
    expect(deps.deleteSkill).toHaveBeenCalledTimes(1);
    expect(deps.deleteFile).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      name: 'reports 422 skill_import_incomplete and leaves stored files intact when durable cleanup is deferred',
      finalizationEnabled: false,
      claimSucceeds: true,
      blobDeleteFails: false,
      expectedStatus: 422,
      expectedError: 'skill_import_incomplete',
      expectSkillId: false,
      expectStrategyDelete: false,
    },
    {
      name: 'reports 500 skill_import_cleanup_incomplete when the skill is hidden but blob cleanup fails',
      finalizationEnabled: true,
      claimSucceeds: true,
      blobDeleteFails: true,
      expectedStatus: 500,
      expectedError: 'skill_import_cleanup_incomplete',
      expectSkillId: false,
      expectStrategyDelete: true,
    },
    {
      name: 'reports 500 skill_import_cleanup_incomplete when another server holds the deletion claim',
      finalizationEnabled: true,
      claimSucceeds: false,
      blobDeleteFails: false,
      expectedStatus: 500,
      expectedError: 'skill_import_cleanup_incomplete',
      expectSkillId: false,
      expectStrategyDelete: false,
    },
    {
      name: 'reports 500 skill_import_rollback_failed when the skill could not be marked deleted',
      finalizationEnabled: false,
      claimSucceeds: true,
      beginFails: true,
      blobDeleteFails: false,
      expectedStatus: 500,
      expectedError: 'skill_import_rollback_failed',
      expectSkillId: true,
      expectStrategyDelete: false,
    },
  ])(
    '$name',
    async ({
      finalizationEnabled,
      claimSucceeds,
      beginFails,
      blobDeleteFails,
      expectedStatus,
      expectedError,
      expectSkillId,
      expectStrategyDelete,
    }) => {
      const deps = mockImportDeps();
      const persistedFile = {
        author: new Types.ObjectId().toString(),
        source: FileSources.local,
        file_id: 'f1',
        filepath: '/tmp/imported-file',
      };
      const strategyDeleteFile = jest.fn(async () => {
        if (blobDeleteFails) throw new Error('storage down');
      });
      const service = createSkillDeletionService({
        persistence: {
          beginSkillDeletion: jest.fn(async (id: string) => {
            if (beginFails) throw new Error('db down');
            return { skillId: id };
          }),
          getSkillDeletion: jest.fn(async () => null),
          claimSkillDeletion: jest.fn(async () => claimSucceeds),
          refreshSkillDeletionClaim: jest.fn(async () => true),
          noteSkillDeletionAttempt: jest.fn(async () => undefined),
          releaseSkillDeletionClaim: jest.fn(async () => undefined),
          scheduleSkillDeletionRecheck: jest.fn(async () => true),
          hasInFlightSkillUploads: jest.fn(async () => false),
          iterateSkillCleanupFiles: async function* () {
            yield [persistedFile];
          },
          iterateSkillCleanupIntents: async function* () {},
          listExistingSkillFileIds: jest.fn(async () => []),
          deleteSkillFileAfterBlob: jest.fn(async () => true),
          markSkillUploadIntentCleaned: jest.fn(async () => undefined),
          finalizeSkillDeletion: jest.fn(async () => ({
            deleted: true,
            skillAbsent: true,
            cleanupComplete: true,
            failedCleanupSteps: [],
          })),
          completeSkillDeletion: jest.fn(async () => true),
          reopenSkillDeletion: jest.fn(async () => undefined),
        } as unknown as Parameters<typeof createSkillDeletionService>[0]['persistence'],
        loadConfig: async () =>
          ({ skillDeletion: { finalizationEnabled } }) as unknown as AppConfig,
        getStrategyFunctions: () => ({ deleteFile: strategyDeleteFile }),
        runAsSystem: (fn) => fn(),
        logger: { error: jest.fn(), warn: jest.fn() },
      });
      deps.deleteSkill = service.deleteSkillForLegacy;
      deps.deleteFile = jest.fn(async () => undefined);

      const zip = new JSZip();
      zip.file('SKILL.md', '---\nname: zip-rollback\ndescription: Rollback test.\n---\n# Body');
      zip.file('queries.sql', 'select 1;');
      zip.file('scripts/bad name?.exe', 'nope');
      const buffer = await zip.generateAsync({ type: 'nodebuffer' });
      const res = mockResponse();

      await createImportHandler(deps)(mockZipRequest(buffer), res);

      expect(res.status).toHaveBeenCalledWith(expectedStatus);
      const failure = importFailure(res.body);
      expect(failure.error).toBe(expectedError);
      expect(failure.failedFiles).toEqual([
        { path: 'scripts/bad name?.exe', reason: 'invalid_path' },
      ]);
      expect(failure.skillId != null).toBe(expectSkillId);
      expect(deps.deleteFile).not.toHaveBeenCalled();
      if (!expectStrategyDelete) {
        expect(strategyDeleteFile).not.toHaveBeenCalled();
      }
    },
  );

  describe.each([false, true])('persisted path validation with preflight=%s', (preflight) => {
    const config = preflight
      ? mockAppConfig({
          files: {
            pii: {
              fields: ['content'],
              starterPatterns: [],
              customPatterns: [{ id: 'private_token', label: 'private token', regex: 'PRIVATE' }],
            },
          },
        })
      : undefined;

    it.each(['references/' + 'a'.repeat(486) + '.txt', 'SKILL.md/resource.txt'])(
      'rejects %s before writing storage',
      async (relativePath) => {
        const deps = mockImportDeps();
        const zip = await JSZip.loadAsync(await zipWithAdditionalFiles(0, 0));
        zip.file(`bundle/${relativePath}`, 'safe content');
        const markdown = await zip.file('SKILL.md')!.async('string');
        zip.remove('SKILL.md');
        zip.file('bundle/SKILL.md', markdown);
        const res = mockResponse();

        await createImportHandler(deps)(
          mockZipRequest(await zip.generateAsync({ type: 'nodebuffer' }), config),
          res,
        );

        expect(res.statusCode).toBe(422);
        expect(importFailure(res.body).failedFiles).toEqual([
          { path: relativePath, reason: 'invalid_path' },
        ]);
        expect(deps.saveBuffer).not.toHaveBeenCalled();
        expect(deps.upsertSkillFile).not.toHaveBeenCalled();
      },
    );

    it('accepts a persisted path at the 500-character boundary', async () => {
      const deps = mockImportDeps();
      const zip = await JSZip.loadAsync(await zipWithAdditionalFiles(0, 0));
      const relativePath = 'references/' + 'a'.repeat(485) + '.txt';
      zip.file(relativePath, 'safe content');
      const res = mockResponse();

      await createImportHandler(deps)(
        mockZipRequest(await zip.generateAsync({ type: 'nodebuffer' }), config),
        res,
      );

      expect(relativePath).toHaveLength(500);
      expect(res.statusCode).toBe(201);
      expect(deps.upsertSkillFile).toHaveBeenCalledWith(expect.objectContaining({ relativePath }));
    });
  });

  it.each([1, 3, undefined])(
    'awaits every blob cleanup with concurrency=%s even when deletions fail',
    async (concurrency) => {
      const deps = mockImportDeps();
      const zip = await JSZip.loadAsync(await zipWithAdditionalFiles(20, 64));
      zip.file('invalid path.txt', 'trigger rollback after the successful writes');
      let active = 0;
      let peak = 0;
      let started = 0;
      let finished = 0;
      const failures: number[] = [];
      deps.deleteFile = jest.fn(async () => {
        const index = started++;
        active++;
        peak = Math.max(peak, active);
        try {
          await new Promise<void>((resolve) => setImmediate(resolve));
          if (index === 0 || index === 19) {
            failures.push(index);
            throw new Error('storage unavailable');
          }
        } finally {
          active--;
          finished++;
        }
      });
      const config = mockAppConfig({});
      config.fileConfig = { skills: { importCleanupConcurrency: concurrency } };
      const res = mockResponse();

      await createImportHandler(deps)(
        mockZipRequest(await zip.generateAsync({ type: 'nodebuffer' }), config),
        res,
      );

      expect(peak).toBe(concurrency ?? 8);
      expect(finished).toBe(20);
      expect(active).toBe(0);
      expect(failures).toEqual([0, 19]);
      expect(deps.deleteFile).toHaveBeenCalledTimes(20);
      expect(res.statusCode).toBe(500);
      expect(importFailure(res.body).error).toBe('skill_import_cleanup_incomplete');
    },
  );

  it('bounds SKILL.md inflation even when archive headers understate its size', async () => {
    const kib = 1024;
    const deps = mockImportDeps({
      maxZipBytes: 1024 * kib,
      maxEntries: 10,
      maxSingleFileBytes: kib,
      maxDecompressedBytes: 16 * kib,
    });
    const handler = createImportHandler(deps);
    const oversized = await zipWithSkillMarkdown(
      [
        '---',
        'name: forged-size-skill',
        'description: Forged size regression.',
        '---',
        'A'.repeat(64 * kib),
      ].join('\n'),
    );
    const res = mockResponse();

    await handler(mockZipRequest(forgeSkillMarkdownDeclaredSize(oversized, 1)), res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.body).toEqual({ error: 'SKILL.md exceeds maximum file size' });
    expect(deps.createSkill).not.toHaveBeenCalled();
  });

  it('rejects malformed YAML frontmatter in markdown imports', async () => {
    const deps = mockImportDeps();
    const handler = createImportHandler(deps);
    const res = mockResponse();

    await handler(mockMarkdownRequest('---\nname: [\n---\n\nbody'), res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.body).toEqual(
      expect.objectContaining({
        error: 'Validation failed',
        issues: expect.arrayContaining([
          expect.objectContaining({
            field: 'frontmatter',
            code: 'INVALID_YAML',
          }),
        ]),
      }),
    );
    expect(deps.createSkill).not.toHaveBeenCalled();
  });

  it('rejects malformed YAML frontmatter in archive imports', async () => {
    const deps = mockImportDeps();
    const handler = createImportHandler(deps);
    const res = mockResponse();
    const buffer = await zipWithSkillMarkdown('---\nname: [\n---\n\nbody');

    await handler(mockZipRequest(buffer), res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.body).toEqual(
      expect.objectContaining({
        error: 'Validation failed',
        issues: expect.arrayContaining([
          expect.objectContaining({
            field: 'frontmatter',
            code: 'INVALID_YAML',
          }),
        ]),
      }),
    );
    expect(deps.createSkill).not.toHaveBeenCalled();
  });

  it('blocks configured Markdown content before creating a skill', async () => {
    const deps = mockImportDeps();
    const handler = createImportHandler(deps);
    const res = mockResponse();
    const config = mockAppConfig({
      skills: {
        pii: {
          fields: ['instructions'],
          starterPatterns: [],
          customPatterns: [{ id: 'private_token', label: 'private token', regex: 'PRIVATE-\\d+' }],
        },
      },
    });
    const markdown = [
      '---',
      'name: filtered-skill',
      'description: A filtered skill used by tests.',
      '---',
      'Use PRIVATE-1234 to authenticate.',
    ].join('\n');

    await handler(mockMarkdownRequest(markdown, 'filtered-skill.md', config), res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.body).toEqual(
      expect.objectContaining({
        error: 'content_filter_block',
        source: 'skill',
        field: 'instructions',
      }),
    );
    expect(deps.createSkill).not.toHaveBeenCalled();
  });

  it('does not traverse unselected nested frontmatter for a name-only policy', async () => {
    const deps = mockImportDeps();
    const handler = createImportHandler(deps);
    const res = mockResponse();
    const config = mockAppConfig({
      skills: {
        pii: {
          fields: ['name'],
          starterPatterns: [],
          customPatterns: [{ id: 'private_token', label: 'private token', regex: 'PRIVATE-DEEP' }],
        },
      },
    });

    await handler(
      mockMarkdownRequest(
        deeplyNestedFrontmatterMarkdown('PRIVATE-DEEP'),
        'scoped-skill.md',
        config,
      ),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(201);
    expect(deps.createSkill).toHaveBeenCalledTimes(1);
    expect(deps.grantPermission).toHaveBeenCalledTimes(1);
  });

  it('fails closed when selected frontmatter exceeds the traversal budget', async () => {
    const deps = mockImportDeps();
    const handler = createImportHandler(deps);
    const res = mockResponse();
    const config = mockAppConfig({
      skills: {
        pii: {
          fields: ['frontmatter'],
          starterPatterns: [],
          customPatterns: [{ id: 'private_token', label: 'private token', regex: 'PRIVATE-DEEP' }],
        },
      },
    });

    await handler(
      mockMarkdownRequest(
        deeplyNestedFrontmatterMarkdown('PRIVATE-DEEP'),
        'scoped-skill.md',
        config,
      ),
      res,
    );

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.body).toEqual(
      expect.objectContaining({
        error: 'content_filter_uninspectable',
        source: 'skill',
        field: 'frontmatter',
      }),
    );
    expect(JSON.stringify(res.body)).not.toContain('PRIVATE-DEEP');
    expect(deps.createSkill).not.toHaveBeenCalled();
  });

  it('fails closed for oversized Markdown selected by the skill file_text policy', async () => {
    const deps = mockImportDeps({ maxContentInspectionBytes: 64 });
    const handler = createImportHandler(deps);
    const res = mockResponse();
    const config = mockAppConfig({
      skills: {
        pii: {
          fields: ['file_text'],
          starterPatterns: ['sk_prefix'],
        },
      },
    });
    const markdown = [
      '---',
      'name: oversized-skill',
      'description: An oversized skill used by tests.',
      '---',
      'A'.repeat(128),
    ].join('\n');

    await handler(mockMarkdownRequest(markdown, 'oversized-skill.md', config), res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.body).toEqual(
      expect.objectContaining({
        error: 'content_filter_uninspectable',
        source: 'file',
        field: 'content',
      }),
    );
    expect(deps.createSkill).not.toHaveBeenCalled();
  });

  it('preflights all known-text archive files before creating or storing content', async () => {
    const deps = mockImportDeps();
    const handler = createImportHandler(deps);
    const res = mockResponse();
    const config = mockAppConfig({
      files: {
        pii: {
          fields: ['extracted_text'],
          starterPatterns: [],
          customPatterns: [{ id: 'private_token', label: 'private token', regex: 'PRIVATE-\\d+' }],
        },
      },
    });
    const zip = new JSZip();
    zip.file(
      'SKILL.md',
      [
        '---',
        'name: archive-filter',
        'description: Archive filtering test skill.',
        '---',
        '# Safe instructions',
      ].join('\n'),
    );
    zip.file('references/safe.txt', 'Safe content');
    zip.file('references/private.txt', 'Use PRIVATE-1234 to authenticate.');
    const buffer = await zip.generateAsync({ type: 'nodebuffer' });

    await handler(mockZipRequest(buffer, config), res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.body).toEqual(
      expect.objectContaining({
        error: 'content_filter_block',
        source: 'file',
        field: 'extracted_text',
      }),
    );
    expect(deps.createSkill).not.toHaveBeenCalled();
    expect(deps.saveBuffer).not.toHaveBeenCalled();
    expect(deps.upsertSkillFile).not.toHaveBeenCalled();
  });

  it('allows archives beyond the content inspection budget in compatibility mode', async () => {
    const kib = 1024;
    const deps = mockImportDeps({
      maxZipBytes: 1024 * kib,
      maxEntries: 50,
      maxSingleFileBytes: 16 * kib,
      maxDecompressedBytes: 128 * kib,
      maxContentInspectionBytes: 3 * kib,
    });
    const handler = createImportHandler(deps);
    const res = mockResponse();
    const config = mockAppConfig({
      files: {
        pii: {
          fields: ['extracted_text'],
          starterPatterns: [],
          customPatterns: [{ id: 'private_token', label: 'private token', regex: 'PRIVATE-\\d+' }],
        },
      },
    });
    const buffer = await zipWithAdditionalFiles(10, 2 * kib);
    const streamSpy = spyOnZipEntryStreams();

    try {
      await handler(mockZipRequest(buffer, config), res);

      expect(res.status).toHaveBeenCalledWith(201);
      expect(streamSpy.mock.calls.length).toBeGreaterThan(3);
      expect(deps.createSkill).toHaveBeenCalledTimes(1);
      expect(deps.grantPermission).toHaveBeenCalledTimes(1);
      expect(deps.saveBuffer).toHaveBeenCalledTimes(10);
      expect(deps.upsertSkillFile).toHaveBeenCalledTimes(10);
    } finally {
      streamSpy.mockRestore();
    }
  });

  it('blocks archives beyond the content inspection budget in fail-closed mode', async () => {
    const kib = 1024;
    const deps = mockImportDeps({
      maxZipBytes: 1024 * kib,
      maxEntries: 50,
      maxSingleFileBytes: 16 * kib,
      maxDecompressedBytes: 128 * kib,
      maxContentInspectionBytes: 3 * kib,
    });
    const handler = createImportHandler(deps);
    const res = mockResponse();
    const config = mockAppConfig({
      files: {
        pii: {
          fields: ['extracted_text'],
          uninspectable: 'block',
          starterPatterns: [],
          customPatterns: [{ id: 'private_token', label: 'private token', regex: 'PRIVATE-\\d+' }],
        },
      },
    });
    const buffer = await zipWithAdditionalFiles(10, 2 * kib);

    await handler(mockZipRequest(buffer, config), res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.body).toEqual({
      error: 'content_filter_uninspectable',
      message: 'Submitted file content could not be inspected before processing.',
      source: 'file',
      field: 'extracted_text',
    });
    expect(deps.createSkill).not.toHaveBeenCalled();
    expect(deps.grantPermission).not.toHaveBeenCalled();
    expect(deps.saveBuffer).not.toHaveBeenCalled();
    expect(deps.upsertSkillFile).not.toHaveBeenCalled();
  });

  it('fails closed beyond the archive budget when skill file_text is selected', async () => {
    const kib = 1024;
    const deps = mockImportDeps({
      maxZipBytes: 1024 * kib,
      maxEntries: 50,
      maxSingleFileBytes: 16 * kib,
      maxDecompressedBytes: 128 * kib,
      maxContentInspectionBytes: 3 * kib,
    });
    const handler = createImportHandler(deps);
    const res = mockResponse();
    const config = mockAppConfig({
      skills: {
        pii: {
          fields: ['file_text'],
          starterPatterns: ['sk_prefix'],
        },
      },
      files: {
        pii: {
          fields: ['content'],
          starterPatterns: [],
          uninspectable: 'allow',
        },
      },
    });
    const buffer = await zipWithAdditionalFiles(10, 2 * kib);

    await handler(mockZipRequest(buffer, config), res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.body).toEqual(
      expect.objectContaining({
        error: 'content_filter_uninspectable',
        source: 'file',
        field: 'content',
      }),
    );
    expect(deps.createSkill).not.toHaveBeenCalled();
    expect(deps.saveBuffer).not.toHaveBeenCalled();
    expect(deps.upsertSkillFile).not.toHaveBeenCalled();
  });

  it('does not apply the content inspection budget to filename-only filters', async () => {
    const kib = 1024;
    const deps = mockImportDeps({
      maxContentInspectionBytes: 1,
    });
    const handler = createImportHandler(deps);
    const res = mockResponse();
    const config = mockAppConfig({
      skills: {
        pii: {
          fields: ['file_name'],
          starterPatterns: [],
          customPatterns: [{ id: 'private_token', label: 'private token', regex: 'PRIVATE-\\d+' }],
        },
      },
    });
    const buffer = await zipWithAdditionalFiles(1, 2 * kib);

    await handler(mockZipRequest(buffer, config), res);

    expect(res.status).toHaveBeenCalledWith(201);
    expect(deps.createSkill).toHaveBeenCalledTimes(1);
    expect(deps.saveBuffer).toHaveBeenCalledTimes(1);
    expect(deps.upsertSkillFile).toHaveBeenCalledTimes(1);
  });

  it('keeps archive files on one persistence pass for unrelated filters', async () => {
    const deps = mockImportDeps();
    const handler = createImportHandler(deps);
    const buffer = await zipWithAdditionalFiles(3, 128);
    const streamSpy = spyOnZipEntryStreams();
    const res = mockResponse();
    const config = mockAppConfig({
      messages: {
        pii: {
          fields: ['text'],
        },
      },
    });

    try {
      await handler(mockZipRequest(buffer, config), res);

      expect(res.status).toHaveBeenCalledWith(201);
      expect(streamSpy).toHaveBeenCalledTimes(4);
      expect(deps.saveBuffer).toHaveBeenCalledTimes(3);
    } finally {
      streamSpy.mockRestore();
    }
  });

  it.each([
    [
      'skill',
      {
        skills: {
          pii: {
            fields: ['file_text'],
            starterPatterns: [],
          },
        },
      },
    ],
    [
      'file',
      {
        files: {
          pii: {
            fields: ['extracted_text'],
            starterPatterns: [],
          },
        },
      },
    ],
  ] as Array<[string, FiltersConfig]>)(
    'keeps archive files on one persistence pass for an inactive %s policy',
    async (_source, filters) => {
      const deps = mockImportDeps();
      const handler = createImportHandler(deps);
      const buffer = await zipWithAdditionalFiles(3, 128);
      const streamSpy = spyOnZipEntryStreams();
      const res = mockResponse();

      try {
        await handler(mockZipRequest(buffer, mockAppConfig(filters)), res);

        expect(res.status).toHaveBeenCalledWith(201);
        expect(streamSpy).toHaveBeenCalledTimes(4);
        expect(deps.saveBuffer).toHaveBeenCalledTimes(3);
      } finally {
        streamSpy.mockRestore();
      }
    },
  );

  it('does not decode binary archive file bytes for filtering', async () => {
    const deps = mockImportDeps();
    const handler = createImportHandler(deps);
    const res = mockResponse();
    const config = mockAppConfig({
      files: {
        pii: {
          fields: ['extracted_text'],
          starterPatterns: [],
          customPatterns: [{ id: 'private_token', label: 'private token', regex: 'PRIVATE-\\d+' }],
        },
      },
    });
    const zip = new JSZip();
    zip.file(
      'SKILL.md',
      [
        '---',
        'name: binary-filter',
        'description: Binary filtering test skill.',
        '---',
        '# Safe instructions',
      ].join('\n'),
    );
    zip.file(
      'assets/private.png',
      Buffer.concat([Buffer.from([0, 255, 0]), Buffer.from('PRIVATE-1234')]),
    );
    const buffer = await zip.generateAsync({ type: 'nodebuffer' });
    const streamSpy = spyOnZipEntryStreams();

    try {
      await handler(mockZipRequest(buffer, config), res);

      expect(res.status).toHaveBeenCalledWith(201);
      expect(streamSpy).toHaveBeenCalledTimes(3);
      expect(deps.createSkill).toHaveBeenCalledTimes(1);
      expect(deps.saveBuffer).toHaveBeenCalledTimes(1);
      expect(deps.upsertSkillFile).toHaveBeenCalledTimes(1);
    } finally {
      streamSpy.mockRestore();
    }
  });

  it('fails closed for binary archive entries selected by skill file_text', async () => {
    const deps = mockImportDeps();
    const handler = createImportHandler(deps);
    const res = mockResponse();
    const config = mockAppConfig({
      skills: {
        pii: {
          fields: ['file_text'],
          starterPatterns: ['sk_prefix'],
        },
      },
    });
    const zip = new JSZip();
    zip.file(
      'SKILL.md',
      [
        '---',
        'name: binary-skill-filter',
        'description: Binary skill filtering test.',
        '---',
        '# Safe instructions',
      ].join('\n'),
    );
    zip.file('assets/private.png', Buffer.from([0, 255, 0, 137, 80, 78, 71]));
    const buffer = await zip.generateAsync({ type: 'nodebuffer' });

    await handler(mockZipRequest(buffer, config), res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.body).toEqual(
      expect.objectContaining({
        error: 'content_filter_uninspectable',
        source: 'file',
        field: 'content',
      }),
    );
    expect(deps.createSkill).not.toHaveBeenCalled();
    expect(deps.saveBuffer).not.toHaveBeenCalled();
    expect(deps.upsertSkillFile).not.toHaveBeenCalled();
  });

  it('blocks opaque archive entries before creating or storing a skill when fail-closed', async () => {
    const deps = mockImportDeps();
    const handler = createImportHandler(deps);
    const res = mockResponse();
    const config = mockAppConfig({
      files: {
        pii: {
          fields: ['content'],
          uninspectable: 'block',
        },
      },
    } as FiltersConfig);
    const zip = new JSZip();
    zip.file(
      'SKILL.md',
      [
        '---',
        'name: binary-filter',
        'description: Binary filtering test skill.',
        '---',
        '# Safe instructions',
      ].join('\n'),
    );
    zip.file('assets/private.png', Buffer.from([0, 255, 0, 137, 80, 78, 71]));
    const buffer = await zip.generateAsync({ type: 'nodebuffer' });

    await handler(mockZipRequest(buffer, config), res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.body).toEqual({
      error: 'content_filter_uninspectable',
      message: 'Submitted file content could not be inspected before processing.',
      source: 'file',
      field: 'content',
    });
    expect(deps.createSkill).not.toHaveBeenCalled();
    expect(deps.saveBuffer).not.toHaveBeenCalled();
    expect(deps.upsertSkillFile).not.toHaveBeenCalled();
  });
});

describe('GitHub skill import', () => {
  it.each([
    ['owner/repo', 'HEAD', '', undefined],
    ['npx skills add owner/repo@writer', 'HEAD', '', 'writer'],
    ['skills add https://github.com/owner/repo.git --skill writer', 'HEAD', '', 'writer'],
    ['https://github.com/owner/repo/tree/main/skills/writer', 'main', 'skills/writer', undefined],
  ])('reads %s without running a command', (input, ref, folder, skill) => {
    expect(parseGitHubSkillSource(input)).toEqual({
      owner: 'owner',
      repo: 'repo',
      ref,
      folder,
      skill,
    });
  });

  it.each([
    'https://github.com.example.org/owner/repo',
    'https://github.com@localhost/owner/repo',
    'http://github.com/owner/repo',
    'https://127.0.0.1/owner/repo',
    'owner/repo/tree/main/../secret',
    'owner/repo/tree/main/%2e%2e',
    'npx skills add owner/repo && echo hello',
  ])('rejects %s', (input) => {
    expect(parseGitHubSkillSource(input)).toBeNull();
  });

  it('gates discovery, then imports only the chosen folder at the listed commit', async () => {
    const zip = new JSZip();
    const commit = 'a'.repeat(40);
    zip.file('repo-HEAD/one/SKILL.md', '---\nname: first\ndescription: First\n---\nOne');
    zip.file('repo-HEAD/two/SKILL.md', '---\nname: second\ndescription: Second\n---\nTwo');
    zip.file('repo-HEAD/two/reference.txt', 'Reference');
    zip.file('repo-HEAD/README.md', 'Outside the selected skill');
    const data = await zip.generateAsync({ type: 'nodebuffer', comment: commit });
    const req = mockZipRequest(Buffer.alloc(0));
    const handler = createImportHandler({
      ...mockImportDeps(),
      download: async (path) => {
        if (path !== `owner/repo/zip/${req.body.selection?.commit ?? 'HEAD'}`) {
          throw new Error('Unexpected repository revision');
        }
        return data;
      },
    });
    delete req.file;
    req.body = { source: 'npx skills add owner/repo' };
    req.config = { ...mockAppConfig({}), interfaceConfig: { skills: { githubImport: false } } };
    const denied = mockResponse();
    await handler(req, denied);
    expect(denied.statusCode).toBe(403);
    req.config = mockAppConfig({});
    const list = mockResponse();
    await handler(req, list);
    expect(list.body).toEqual({
      commit,
      choices: [
        { name: 'first', path: 'one' },
        { name: 'second', path: 'two' },
      ],
    });
    req.body.selection = { commit, path: 'two' };
    const saved = mockResponse();
    await handler(req, saved);
    expect(saved.statusCode).toBe(201);
    expect(importSummary(saved.body).filesProcessed).toBe(1);
  });

  it.each([
    [404, {}, 404, 'skill_repository_not_found'],
    [403, {}, 404, 'skill_repository_not_found'],
    [413, {}, 413, 'skill_repository_too_large'],
    [503, {}, 502, 'github_unavailable'],
    [429, {}, 429, 'github_rate_limited'],
    [403, { 'x-ratelimit-remaining': '0' }, 429, 'github_rate_limited'],
    [429, { 'retry-after': '60' }, 429, 'github_rate_limited'],
    [504, {}, 504, 'github_timeout'],
  ] as const)('reports GitHub %i %j safely', async (status, headers, expected, error) => {
    const req = mockZipRequest(Buffer.alloc(0));
    req.body = { source: 'owner/repo' };
    const res = mockResponse();
    await createImportHandler({
      ...mockImportDeps(),
      download: async () => {
        throw Object.assign(new Error('private'), {
          isAxiosError: true,
          response: { status, headers, data: Buffer.from('private') },
        });
      },
    })(req, res);
    expect(res.statusCode).toBe(expected);
    expect(res.body).toEqual({
      error,
      ...('retry-after' in headers && { retryAt: expect.any(Number) }),
    });
  });

  it.each([403, 429])('reports only retry times GitHub gave for a %i limit', async (status) => {
    const now = 1800000000000;
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
    const limited = async (headers: Record<string, string>) => {
      const req = mockZipRequest(Buffer.alloc(0));
      req.body = { source: 'owner/repo' };
      const res = mockResponse();
      await createImportHandler({
        ...mockImportDeps(),
        download: async () => {
          throw Object.assign(new Error(), {
            isAxiosError: true,
            response: { status, headers, data: Buffer.from('secondary rate limit') },
          });
        },
      })(req, res);
      expect(res.statusCode).toBe(429);
      return res.body;
    };
    const later = { error: 'github_rate_limited' };
    const reset = { 'x-ratelimit-reset': String(now / 1000 + 1800) };
    try {
      expect(await limited({})).toEqual(later);
      expect(await limited({ ...reset, 'x-ratelimit-remaining': '97' })).toEqual(later);
      expect(await limited({ ...reset, 'x-ratelimit-remaining': '0' })).toEqual({
        ...later,
        retryAt: now + 1800000,
      });
      for (const delay of ['30', new Date(now + 30000).toUTCString()]) {
        expect(await limited({ ...reset, 'retry-after': delay })).toEqual({
          ...later,
          retryAt: now + 30000,
        });
      }
      expect(await limited({ 'retry-after': 'invalid' })).toEqual(later);
    } finally {
      clock.mockRestore();
    }
  });

  it('bounds running installs per user and per process, then frees the slot', async () => {
    let fail = () => {};
    const handler = createImportHandler({
      ...mockImportDeps(),
      download: () =>
        new Promise<Buffer>((_resolve, reject) => {
          fail = () => reject(new Error('offline'));
        }),
    });
    const install = (userId: string) => {
      const req = mockZipRequest(Buffer.alloc(0));
      req.user = { ...req.user!, id: userId };
      req.config = {
        ...mockAppConfig({}),
        interfaceConfig: { skills: { githubImportConcurrency: 1 } },
      };
      req.body = { source: 'owner/repo' };
      const res = mockResponse();
      return { res, done: handler(req, res) };
    };
    const running = install('first');
    for (const userId of ['first', 'second']) {
      const busy = install(userId);
      await busy.done;
      expect(busy.res.body).toEqual({ error: 'github_import_busy' });
    }
    fail();
    await running.done;
    expect(running.res.statusCode).toBe(502);
    const next = install('second');
    fail();
    await next.done;
    expect(next.res.statusCode).toBe(502);
  });
});
