import { z } from 'zod';
import { isUtf8 } from 'node:buffer';
import { ARTIFACT_TITLE_MAX_LENGTH, isArtifactCursor } from '@librechat/data-schemas';
import type {
  TArtifactBuildError,
  TArtifactErrorCode,
  TArtifactEmbeds,
  TArtifactLive,
} from 'librechat-data-provider';
import type { ArtifactFileInput, ArtifactKind } from '@librechat/data-schemas';
import { parseEmbeds } from './embed/declare';
import { parseLive } from './live/declare';

export type Parsed<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      error: { code: TArtifactErrorCode; path?: string; errors?: TArtifactBuildError[] };
    };

const file = z.object({
  path: z.string(),
  content: z.string(),
  encoding: z.enum(['utf8', 'base64']).default('utf8'),
});
const number = z.number().int().min(1);
const queryNumber = z.coerce.number().int().min(1);

const createSchema = z.object({
  records: z.literal(true).optional(),
  title: z.string(),
  description: z.string().optional(),
  kind: z.enum(['html', 'react', 'document', 'diagram']),
  files: z.array(file),
  entry: z.string().optional(),
  live: z.unknown().optional(),
  embeds: z.unknown().optional(),
});

const publishSchema = z.object({
  baseVersion: number,
  from: number.optional(),
  files: z.array(file).optional(),
  remove: z.array(z.string()).optional(),
  entry: z.string().optional(),
  label: z.string().optional(),
  title: z.string().optional(),
  live: z.unknown().optional(),
  embeds: z.unknown().optional(),
});

const copySchema = z.object({
  version: number,
  title: z.string().optional(),
  key: z.string().min(1).max(100).optional(),
});

const updateSchema = z
  .object({
    expectedRevision: number,
    title: z.string().optional(),
    description: z.string().optional(),
  })
  .refine(({ title, description }) => title !== undefined || description !== undefined);

const labelSchema = z.object({ label: z.string().nullable() });

const listSchema = z.object({
  scope: z.enum(['mine', 'shared', 'all']).default('mine'),
  archived: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),
  query: z.string().max(ARTIFACT_TITLE_MAX_LENGTH).optional(),
  limit: queryNumber.optional(),
  cursor: z.string().refine(isArtifactCursor).optional(),
});

const versionListSchema = z.object({
  limit: queryNumber.optional(),
  before: queryNumber.optional(),
});

type FileInput = z.infer<typeof file>;

export interface CreateInput {
  records?: true;
  title: string;
  description?: string;
  kind: ArtifactKind;
  files: ArtifactFileInput[];
  entry?: string;
  live?: TArtifactLive;
  embeds?: TArtifactEmbeds;
}

export interface PublishInput {
  baseVersion: number;
  from?: number;
  files: ArtifactFileInput[];
  remove?: string[];
  entry?: string;
  label?: string;
  title?: string;
  /** Null takes the calls away. Left out, they are those of the version this one starts from. */
  live?: TArtifactLive | null;
  /** The same for the artifacts that the page shows. */
  embeds?: TArtifactEmbeds | null;
}

export interface CopyInput {
  version: number;
  title?: string;
  /** Names this one copy, for a request that may be repeated. */
  key?: string;
}

export interface UpdateInput {
  expectedRevision: number;
  title?: string;
  description?: string;
}

export interface ListInput {
  scope: 'mine' | 'shared' | 'all';
  archived: boolean;
  /** Part of the title. */
  query?: string;
  /** Only artifacts with a version made in this conversation. */
  conversationId?: string;
  limit?: number;
  cursor?: string;
  /** Adds who made each artifact of others, and whether it is shared with everyone. */
  withOwners?: boolean;
  /** Also say which ones have a public link, to whoever may share them. */
  withLinks?: boolean;
}

export interface VersionListInput {
  limit?: number;
  before?: number;
}

function parse<T extends z.ZodTypeAny>(schema: T, input: unknown): Parsed<z.output<T>> {
  const parsed = schema.safeParse(input);
  return parsed.success
    ? { ok: true, value: parsed.data }
    : { ok: false, error: { code: 'invalid_request' } };
}

/**
 * Bytes that are valid UTF-8 become text however they were sent. Encoding a text file as
 * base64 therefore does not keep it from the content filters.
 */
function decode(files: FileInput[]): Parsed<ArtifactFileInput[]> {
  const decoded: ArtifactFileInput[] = [];
  for (const { path, content, encoding } of files) {
    if (encoding === 'utf8') {
      decoded.push({ path, content });
      continue;
    }
    const bytes = Buffer.from(content, 'base64');
    if (bytes.toString('base64') !== content) {
      return { ok: false, error: { code: 'invalid_encoding', path } };
    }
    decoded.push({ path, content: isUtf8(bytes) ? bytes.toString() : bytes });
  }
  return { ok: true, value: decoded };
}

/** Null takes away what a page has declared, and what is left out stays as it is. */
function parseDeclared<T>(
  declared: unknown,
  read: (input: unknown) => Parsed<T>,
): Parsed<T | null | undefined> {
  return declared === undefined || declared === null
    ? { ok: true, value: declared }
    : read(declared);
}

export function parseCreate(body: unknown): Parsed<CreateInput> {
  const input = parse(createSchema, body);
  if (!input.ok) {
    return input;
  }
  const { live: calls, embeds: shown, ...rest } = input.value;
  const live = calls === undefined ? undefined : parseLive(calls);
  if (live && !live.ok) {
    return live;
  }
  const embeds = shown === undefined ? undefined : parseEmbeds(shown);
  if (embeds && !embeds.ok) {
    return embeds;
  }
  const files = decode(rest.files);
  if (!files.ok) {
    return files;
  }
  const value = { ...rest, files: files.value };
  return {
    ok: true,
    value: { ...value, ...(live && { live: live.value }), ...(embeds && { embeds: embeds.value }) },
  };
}

export function parsePublish(body: unknown): Parsed<PublishInput> {
  const input = parse(publishSchema, body);
  if (!input.ok) {
    return input;
  }
  const { live: calls, embeds: shown, ...rest } = input.value;
  const live = parseDeclared(calls, parseLive);
  if (!live.ok) {
    return live;
  }
  const embeds = parseDeclared(shown, parseEmbeds);
  if (!embeds.ok) {
    return embeds;
  }
  const files = decode(rest.files ?? []);
  return files.ok
    ? { ok: true, value: { ...rest, files: files.value, live: live.value, embeds: embeds.value } }
    : files;
}

export const parseCopy = (body: unknown): Parsed<CopyInput> => parse(copySchema, body);

export const parseUpdate = (body: unknown): Parsed<UpdateInput> => parse(updateSchema, body);

export const parseLabelChange = (body: unknown): Parsed<{ label: string | null }> =>
  parse(labelSchema, body);

export const parseList = (query: unknown): Parsed<ListInput> => parse(listSchema, query);

export const parseVersionList = (query: unknown): Parsed<VersionListInput> =>
  parse(versionListSchema, query);

/** A version number from a path. Anything else names no version. */
export function parseNumber(value: unknown): number | null {
  const parsed = queryNumber.safeParse(value);
  return parsed.success ? parsed.data : null;
}
