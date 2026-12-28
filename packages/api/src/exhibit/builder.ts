import { z } from 'zod';
import { isUtf8 } from 'node:buffer';
import { exhibitsConfigSchema } from 'librechat-data-provider';
import { ARTIFACT_BUNDLE_ENTRY, isSafeArtifactPath } from '@librechat/data-schemas';
import type {
  ArtifactBuildFailure,
  ArtifactFileInput,
  ArtifactBundle,
  ArtifactResult,
  AppConfig,
} from '@librechat/data-schemas';
import type { AxiosInstance } from 'axios';
import type { CapabilityUser } from '~/middleware/capabilities';
import { codeServerHttpAgent, codeServerHttpsAgent } from '~/utils/code';
import { buildCodeEnvIdentityParams } from '~/files/code/identity';
import { codeExecutionHeaders } from '~/agents/execution';
import { uploadCodeEnvBatch } from '~/files/code/batch';
import { getSafeErrorMetadata } from '~/utils/errors';

/** The names that the program is given in the folder of its run. */
const INPUT = 'artifact-input.json';
const OUTPUT = 'artifact-output.json';
/** The Code API gives back files of up to 10 MB. */
const MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
/** The page, its script and its styles. Besides them only sources that the artifact shows as files. */
const OWN_FILES = 3;

const MAX_ERRORS = 20;
const MAX_TEXT = 500;
const MAX_NAMES = 200;

export type BuildSettings = ReturnType<typeof exhibitsConfigSchema.parse>['react'];

/** A server of an earlier release may have left a configuration without this setting in the cache. */
export const buildSettingsOf = (config: AppConfig | undefined): BuildSettings =>
  config?.exhibits?.react ?? exhibitsConfigSchema.parse({}).react;

export interface BuildInput {
  /** The source whose default export is shown. */
  entry: string;
  files: readonly ArtifactFileInput[];
}

export interface BuildCaller {
  user: CapabilityUser;
  config: AppConfig;
}

/** Turns the sources of an artifact into files that a browser can open without anything else. */
export interface ArtifactBuilder {
  build: (
    caller: BuildCaller,
    input: BuildInput,
    signal?: AbortSignal,
  ) => Promise<ArtifactResult<ArtifactBundle, ArtifactBuildFailure>>;
}

export interface ArtifactBuilderDeps {
  request: AxiosInstance;
  /** The address of the deployment's Code API. Throws where there is none. */
  getBaseUrl: () => string;
  /** Signs the requests as this person, whose limits a build counts against. */
  getAuthHeaders: (user: CapabilityUser) => Promise<Record<string, string>>;
  logger: { warn: (...args: unknown[]) => void };
}

const text = z.string().transform((value) => value.slice(0, MAX_TEXT));
const position = z.number().int().min(1).optional();

const runSchema = z.object({
  code: z.number().nullish(),
  files: z
    .array(z.object({ id: z.string().min(1), name: z.string(), storage_session_id: z.string() }))
    .default([]),
});

const outputSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    toolchain: z.string().regex(/^[\w.-]{1,64}$/),
    entry: z.literal(ARTIFACT_BUNDLE_ENTRY),
    files: z.array(
      z.object({
        path: z.string().refine(isSafeArtifactPath),
        content: z.string(),
        encoding: z.literal('base64').optional(),
      }),
    ),
  }),
  z.object({
    ok: z.literal(false),
    errors: z
      .array(
        z.object({
          code: text,
          message: text,
          path: text.optional(),
          line: position,
          column: position,
          package: text.optional(),
          available: z
            .array(text)
            .transform((names) => names.slice(0, MAX_NAMES))
            .optional(),
        }),
      )
      .min(1)
      .transform((errors) => errors.slice(0, MAX_ERRORS)),
  }),
]);

const toFile = ({ path, content }: ArtifactFileInput) =>
  typeof content === 'string'
    ? { path, content }
    : { path, content: content.toString('base64'), encoding: 'base64' };

/** As for files that a person sends, bytes that are text become text. */
function fromFile(file: { path: string; content: string; encoding?: 'base64' }): ArtifactFileInput {
  const { path, content, encoding } = file;
  if (!encoding) {
    return { path, content };
  }
  const bytes = Buffer.from(content, encoding);
  return { path, content: isUtf8(bytes) ? bytes.toString() : bytes };
}

/**
 * The answer comes from where the sources were handled, so it is trusted no more than they are:
 * what does not look like a bundle is none.
 */
function readOutput(
  raw: string,
  sources: number,
): ArtifactResult<ArtifactBundle, ArtifactBuildFailure> {
  const output = outputSchema.parse(JSON.parse(raw));
  if (!output.ok) {
    return { ok: false, error: { code: 'build_failed', errors: output.errors } };
  }
  const { toolchain, files } = output;
  const paths = new Set(files.map(({ path }) => path.normalize('NFC').toLowerCase()));
  const hasEntry = files.some(({ path }) => path === ARTIFACT_BUNDLE_ENTRY);
  if (!hasEntry || paths.size !== files.length || files.length > sources + OWN_FILES) {
    throw new Error('[exhibit] The build returned files that are no bundle');
  }
  return { ok: true, value: { toolchain, files: files.map(fromFile) } };
}

/**
 * Builds in the Code API of the deployment, whatever environment an agent has: there the program
 * and its libraries are the same for everyone, and the sandbox has no network. A run has no
 * session, so nothing of the person's workspace is in it, and nothing of it stays.
 *
 * Whatever keeps the program from answering is `build_unavailable`, also a Code API that does not
 * have it yet. Only the program itself says that the sources do not build.
 */
export function createArtifactBuilder({
  logger,
  request,
  getBaseUrl,
  getAuthHeaders,
}: ArtifactBuilderDeps): ArtifactBuilder {
  async function run(
    { user, config }: BuildCaller,
    { entry, files }: BuildInput,
    signal: AbortSignal,
  ): ReturnType<ArtifactBuilder['build']> {
    const baseUrl = getBaseUrl();
    const identity = { kind: 'user' as const, id: user.id };
    const headers = {
      'User-Agent': 'LibreChat/1.0',
      ...(await getAuthHeaders(user)),
      ...codeExecutionHeaders({ executionProfile: 'default' }),
    };
    const agents = { httpAgent: codeServerHttpAgent, httpsAgent: codeServerHttpsAgent };

    const sources = Buffer.from(JSON.stringify({ entry, files: files.map(toFile) }));
    const { storage_session_id, files: sent } = await uploadCodeEnvBatch({
      signal,
      request,
      baseUrl,
      headers,
      identity,
      files: [{ filename: INPUT, buffer: sources }],
    });
    const [input] = sent;
    if (input?.status !== 'success') {
      throw new Error('[exhibit] The sources could not be sent to the build');
    }

    const { data: ran } = await request.post<unknown>(
      `${baseUrl}/exec`,
      {
        lang: 'bash',
        code: `artifact-build ${INPUT} ${OUTPUT}`,
        timeout: buildSettingsOf(config).timeoutMs,
        files: [
          {
            name: INPUT,
            kind: identity.kind,
            id: input.fileId,
            resource_id: identity.id,
            storage_session_id,
          },
        ],
      },
      { signal, headers, ...agents },
    );
    const { code, files: made } = runSchema.parse(ran);
    const output = made.find(({ name }) => name === OUTPUT);
    if (!output) {
      logger.warn('[exhibit] The build program gave no answer', { exitCode: code ?? null });
      return { ok: false, error: { code: 'build_unavailable' } };
    }

    const { data } = await request.get<ArrayBuffer>(
      `${baseUrl}/download/${encodeURIComponent(output.storage_session_id)}/${encodeURIComponent(output.id)}`,
      {
        signal,
        headers,
        ...agents,
        responseType: 'arraybuffer',
        maxContentLength: MAX_OUTPUT_BYTES,
        params: buildCodeEnvIdentityParams(identity),
      },
    );
    return readOutput(Buffer.from(data).toString('utf8'), files.length);
  }

  return {
    async build(caller, input, signal) {
      const { timeoutMs } = buildSettingsOf(caller.config);
      const end = AbortSignal.timeout(timeoutMs);
      try {
        return await run(caller, input, signal ? AbortSignal.any([signal, end]) : end);
      } catch (error) {
        signal?.throwIfAborted();
        logger.warn('[exhibit] A build did not finish', {
          ...getSafeErrorMetadata(error),
          timedOut: end.aborted,
        });
        return { ok: false, error: { code: 'build_unavailable' } };
      }
    },
  };
}
