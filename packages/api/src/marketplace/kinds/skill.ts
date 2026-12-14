import { z } from 'zod';
import {
  ResourceType,
  ListingErrorCodes,
  SKILL_TOOLS_CEILING,
  SKILL_FILES_CEILING,
  SKILL_TOOL_LENGTH_CEILING,
  SKILL_NAME_PATTERN,
  SKILL_BODY_MAX_LENGTH,
  SKILL_NAME_MAX_LENGTH,
  SKILL_DESCRIPTION_MAX_LENGTH,
} from 'librechat-data-provider';
import type { ListingCapability } from 'librechat-data-provider';
import type { MarketplaceKind, Projection, KindResult, KindFailure, KindLimits } from './types';
import type { ServerRequest } from '~/types';
import { extractSkillContent } from '~/protection/adapters/submissions';
import { isBinaryBuffer } from '~/skills/binary';
import { buildCard, withOrigin } from './types';
import { redactPath } from '../scan';

/** The skill payload; bundled file text travels beside it, snapshotted, never inline. */

const SKILL_TOOLS_DEFAULT = 100;
const SKILL_TOOL_LENGTH_DEFAULT = 200;

/** Bundled files read at the same time while a version is snapshotted. */
const READ_CONCURRENCY = 4;
export type SkillPayload = {
  name: string;
  description: string;
  body: string;
  allowedTools: string[];
  alwaysApply: boolean;
  disableModelInvocation: boolean;
  files: Array<{ path: string; executable: boolean }>;
};

type SkillBounds = Pick<KindLimits, 'maxAllowedTools' | 'maxAllowedToolLength'>;

/** The payload schema with the `allowedTools` count and entry length bounded. */
export const createSkillSchema = ({
  maxAllowedTools = SKILL_TOOLS_DEFAULT,
  maxAllowedToolLength = SKILL_TOOL_LENGTH_DEFAULT,
}: SkillBounds = {}): z.ZodType<SkillPayload> =>
  z
    .object({
      name: z.string().min(1).max(SKILL_NAME_MAX_LENGTH).regex(SKILL_NAME_PATTERN),
      description: z.string().max(SKILL_DESCRIPTION_MAX_LENGTH),
      body: z.string().max(SKILL_BODY_MAX_LENGTH),
      allowedTools: z.array(z.string().min(1).max(maxAllowedToolLength)).max(maxAllowedTools),
      alwaysApply: z.boolean(),
      disableModelInvocation: z.boolean(),
      files: z
        .array(z.object({ path: z.string().min(1).max(500), executable: z.boolean() }).strict())
        .max(SKILL_FILES_CEILING),
    })
    .strict();

/** The stored-shape bound: the configurable ceilings, since `load` enforces the configured limits. */
export const skillPayloadSchema: z.ZodType<SkillPayload> = createSkillSchema({
  maxAllowedTools: SKILL_TOOLS_CEILING,
  maxAllowedToolLength: SKILL_TOOL_LENGTH_CEILING,
});

/** The skill document fields projection reads; the document carries many more it never touches. */
export interface SkillDoc {
  name: string;
  description: string;
  body?: string;
  allowedTools?: string[];
  alwaysApply?: boolean;
  disableModelInvocation?: boolean;
  deletingAt?: Date;
  author?: { toString(): string } | null;
  marketplace?: { disabled?: boolean; listingId?: { toString(): string } | null };
}

/** A bundled file row; `text` is its content once it has been read and found to be text. */
export interface SkillFileRow {
  relativePath: string;
  bytes: number;
  isExecutable?: boolean;
  category?: string;
  isBinary?: boolean;
  file_id?: string;
  filepath?: string;
  source?: string;
  storageKey?: string;
}

export interface SkillKindDeps {
  getSkillById: (id: string) => Promise<SkillDoc | null>;
  listSkillFiles: (skillId: string) => Promise<SkillFileRow[]>;
  /** The file's bytes, reading at most `maxBytes + 1` of them. */
  readSkillFile: (req: ServerRequest, file: SkillFileRow, maxBytes: number) => Promise<Buffer>;
}

export interface SkillSource {
  skill: SkillDoc;
  files: Array<{ row: SkillFileRow; text: string }>;
}

const toolCapability = (tool: string): ListingCapability =>
  `allowedTools:${encodeURIComponent(tool)}`;

/** Named fields only: no frontmatter, display title, author, sync metadata or storage fields. */
export function projectSkill(source: SkillSource, limits?: SkillBounds): KindResult<Projection> {
  const { skill } = source;
  const parsed = createSkillSchema(limits).safeParse({
    name: skill.name,
    description: skill.description,
    body: skill.body ?? '',
    allowedTools: skill.allowedTools ?? [],
    alwaysApply: skill.alwaysApply === true,
    disableModelInvocation: skill.disableModelInvocation === true,
    files: source.files.map(({ row }) => ({
      path: row.relativePath,
      executable: row.isExecutable === true || row.category === 'script',
    })),
  });
  if (!parsed.success) {
    const path = parsed.error.issues[0]?.path.join('.') || 'payload';
    return { ok: false, error: { code: ListingErrorCodes.INVALID, path } };
  }
  return {
    ok: true,
    value: {
      payload: parsed.data,
      files: source.files.map(({ row, text }) => ({ path: row.relativePath, text })),
    },
  };
}

async function readFiles(
  deps: SkillKindDeps,
  req: ServerRequest,
  rows: SkillFileRow[],
  limits: KindLimits,
): Promise<KindResult<SkillSource['files']>> {
  const fail = (code: KindFailure['code'], path?: string) =>
    ({ ok: false, error: { code, path: path == null ? path : redactPath(path) } }) as const;
  if (rows.length > limits.maxFiles) {
    return fail(ListingErrorCodes.VERSION_TOO_LARGE);
  }
  let declared = 0;
  for (const row of rows) {
    if (row.isBinary === true) {
      return fail(ListingErrorCodes.BINARY_FILE, row.relativePath);
    }
    if (row.bytes > limits.maxFileBytes) {
      return fail(ListingErrorCodes.FILE_TOO_LARGE, row.relativePath);
    }
    declared += row.bytes;
  }
  if (declared > limits.maxVersionBytes) {
    return fail(ListingErrorCodes.VERSION_TOO_LARGE);
  }
  const files: SkillSource['files'] = new Array(rows.length);
  let total = 0;
  let next = 0;
  let failure: ReturnType<typeof fail> | undefined;
  /** Set when a read throws: siblings start no more reads, and the original error propagates. */
  let aborted = false;
  /**
   * A few reads in flight at once: storage round trips overlap, memory stays bounded. Each file is
   * checked as it arrives, so the first oversized one stops the others from starting.
   */
  const worker = async (): Promise<void> => {
    while (failure == null && !aborted && next < rows.length) {
      const index = next++;
      const row = rows[index];
      let buffer: Buffer;
      try {
        buffer = await deps.readSkillFile(req, row, limits.maxFileBytes);
      } catch (error) {
        aborted = true;
        throw error;
      }
      if (failure != null || aborted) {
        return;
      }
      if (buffer.length > limits.maxFileBytes) {
        failure = fail(ListingErrorCodes.FILE_TOO_LARGE, row.relativePath);
      } else if (isBinaryBuffer(buffer)) {
        failure = fail(ListingErrorCodes.BINARY_FILE, row.relativePath);
      } else if ((total += buffer.length) > limits.maxVersionBytes) {
        failure = fail(ListingErrorCodes.VERSION_TOO_LARGE);
      } else {
        files[index] = { row, text: buffer.toString('utf8') };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, rows.length) }, worker));
  if (failure != null) {
    return failure;
  }
  return { ok: true, value: files };
}

export function createSkillKind(deps: SkillKindDeps): MarketplaceKind {
  return {
    kind: 'skill',
    resourceType: ResourceType.SKILL,
    schema: skillPayloadSchema,
    async load({ req, limits }, id) {
      const skill = await deps.getSkillById(id);
      if (!skill || skill.deletingAt || skill.marketplace?.disabled === true) {
        return { ok: false, error: { code: ListingErrorCodes.SOURCE_UNAVAILABLE } };
      }
      const rows = await deps.listSkillFiles(id);
      const files = await readFiles(deps, req, rows, limits);
      if (!files.ok) {
        return files;
      }
      return withOrigin(projectSkill({ skill, files: files.value }, limits), skill);
    },
    capabilities({ payload }) {
      const capabilities = new Set<ListingCapability>();
      for (const tool of payload.allowedTools as string[]) {
        capabilities.add(toolCapability(tool));
      }
      if (payload.alwaysApply === true) {
        capabilities.add('alwaysApply');
      }
      if (payload.disableModelInvocation !== true) {
        capabilities.add('modelInvocation');
      }
      if ((payload.files as Array<{ executable: boolean }>).some((file) => file.executable)) {
        capabilities.add('executableFiles');
      }
      return [...capabilities].sort();
    },
    card({ payload }, input, base) {
      return buildCard(
        { name: String(payload.name), summary: String(payload.description) },
        input,
        base,
      );
    },
    cardFragments(card) {
      return extractSkillContent({
        displayTitle: card.name,
        description: [card.summary, ...card.tags].join(' '),
        category: card.category,
      });
    },
    fragments({ payload, files }) {
      return extractSkillContent({
        name: payload.name as string,
        description: payload.description as string,
        body: payload.body as string,
        files: files.map((file) => ({ name: file.path, text: file.text })),
      });
    },
  };
}
