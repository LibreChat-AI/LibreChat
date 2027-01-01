import { z } from 'zod';
import { randomBytes } from 'node:crypto';
import type { AxiosInstance } from 'axios';
import type {
  FileReference,
  ImportBudget,
  ImportFault,
  ImportResult,
  WorkspaceAccess,
} from './types';
import type { CapabilityUser } from '~/middleware/capabilities';
import type { ArtifactCaller } from '../service';
import {
  codeServerHttpAgent,
  codeServerHttpsAgent,
  createCodeApiRateLimitBudget,
  withCodeApiRateLimit,
} from '~/utils/code';
import { buildCodeEnvIdentityParams } from '~/files/code/identity';
import { codeExecutionHeaders } from '~/agents/execution';
import { findOversized } from '~/files/code/oversized';
import { getSafeErrorMetadata } from '~/utils/errors';
import { baseName, toContent } from './bytes';

const ROOT = '/mnt/data';
/** The Code API gives back files of up to 10 MB, so a larger bundle comes in several. */
const PART_BYTES = 8_000_000;
/** Its own time, because a copy that was given up is removed as well. */
const CLEANUP_MS = 10_000;

export interface WorkspaceDeps {
  request: AxiosInstance;
  /** Signs the requests as this person, whose limits a copy counts against. */
  getAuthHeaders: (user: CapabilityUser) => Promise<Record<string, string>>;
  logger: { warn: (...args: unknown[]) => void };
}

/** A sandbox that gave no usable answer, about which nothing is known of the files. */
export type WorkspaceResult = ImportResult | { ok: false; faults?: undefined };

const runSchema = z.object({
  stdout: z.string().nullish(),
  files: z
    .array(z.object({ id: z.string().min(1), name: z.string(), storage_session_id: z.string() }))
    .default([]),
});

const count = z.number().int().min(0);
const answerSchema = z.object({
  parts: count,
  files: z.array(
    z.union([
      z.object({ size: count }).strict(),
      z.object({
        code: z.enum([
          'file_not_found',
          'file_too_large',
          'version_too_large',
          'not_a_file',
          'outside_workspace',
          'unreadable',
        ]),
        size: count.optional(),
      }),
    ]),
  ),
});

/**
 * Looks at every file first and writes only if all of them can be copied. Links count as the file
 * they lead to, which has to be below the root. The parameters go in as base64, so that no name is
 * ever part of the program.
 */
const program = (input: object): string => `python3 - <<'PY'
import base64, json, os, stat
data = json.loads(base64.b64decode("${Buffer.from(JSON.stringify(input)).toString('base64')}"))
root = os.path.realpath(data["root"])
left = data["left"]
found, contents = [], []
for name in data["paths"]:
    path = os.path.realpath(os.path.join(root, name))
    if not path.startswith(root + os.sep):
        found.append({"code": "outside_workspace"})
        continue
    try:
        info = os.stat(path)
        if not stat.S_ISREG(info.st_mode):
            found.append({"code": "not_a_file"})
            continue
        limit = min(left, data["fileSize"])
        with open(path, "rb") as file:
            content = file.read(limit + 1)
    except (FileNotFoundError, NotADirectoryError):
        found.append({"code": "file_not_found"})
        continue
    except OSError:
        found.append({"code": "unreadable"})
        continue
    if len(content) > limit:
        code = "version_too_large" if left < data["fileSize"] else "file_too_large"
        found.append({"code": code, "size": max(info.st_size, len(content))})
        continue
    left -= len(content)
    found.append({"size": len(content)})
    contents.append(content)
parts = 0
if len(contents) == len(found):
    bundle = b"".join(contents)
    folder = os.path.join(root, data["folder"])
    os.makedirs(folder)
    for start in range(0, len(bundle), data["part"]):
        with open(os.path.join(folder, str(parts) + ".tar"), "wb") as file:
            file.write(bundle[start:start + data["part"]])
        parts += 1
print(json.dumps({"parts": parts, "files": found}))
PY`;

/** A profile, a warning or a library can have printed something first. */
const lastLine = (stdout: string): string => stdout.trimEnd().split('\n').pop() ?? '';

/**
 * Copies files out of the sandbox that an agent works in, with one run and a download for every
 * 8 MB. Whatever comes back was in the hands of that agent, so it is trusted no more than what the
 * agent writes itself.
 */
export function createWorkspaceReader({ request, getAuthHeaders, logger }: WorkspaceDeps) {
  async function copy(
    { user }: ArtifactCaller,
    access: WorkspaceAccess,
    wanted: readonly FileReference[],
    budget: ImportBudget,
    signal: AbortSignal,
  ): Promise<WorkspaceResult> {
    const { baseUrl, executionProfile, sessionId, files = [], runtimeSessionHint } = access;
    const agents = { httpAgent: codeServerHttpAgent, httpsAgent: codeServerHttpsAgent };
    const headers = {
      'User-Agent': 'LibreChat/1.0',
      ...(await getAuthHeaders(user)),
      ...codeExecutionHeaders({ executionProfile }),
    };
    const waits = createCodeApiRateLimitBudget();
    const run = (code: string, runSignal = signal) =>
      withCodeApiRateLimit({
        signal: runSignal,
        budget: waits,
        label: 'copying files from the sandbox',
        attempt: () =>
          request.post<unknown>(
            `${baseUrl}/exec`,
            {
              code,
              lang: 'bash',
              ...(sessionId && { session_id: sessionId }),
              ...(files.length > 0 && { files }),
              ...(runtimeSessionHint && { runtime_session_hint: runtimeSessionHint }),
            },
            { signal: runSignal, headers, ...agents },
          ),
      });

    const folder = `artifact-files-${randomBytes(8).toString('hex')}`;
    const input = {
      folder,
      root: ROOT,
      part: PART_BYTES,
      left: budget.left,
      fileSize: budget.fileSize,
      paths: wanted.map(({ name }) => name),
    };
    const { stdout, files: made } = runSchema.parse((await run(program(input))).data);
    const answer = answerSchema.parse(JSON.parse(lastLine(stdout ?? '')));
    if (answer.files.length !== wanted.length) {
      throw new Error('[exhibit] The sandbox did not answer for every file');
    }
    const faults = answer.files.flatMap((file, index): ImportFault[] => {
      if (!('code' in file)) {
        return [];
      }
      const { name } = wanted[index];
      const tooLarge =
        file.code === 'file_not_found' ? findOversized(access.oversized, name) : undefined;
      if (tooLarge) {
        const { size } = tooLarge;
        return [{ from: 'workspace', file: name, code: 'file_too_large', ...(size && { size }) }];
      }
      const limits = { file_too_large: budget.fileSize, version_too_large: budget.versionSize };
      const limit =
        file.code === 'file_too_large' || file.code === 'version_too_large'
          ? limits[file.code]
          : undefined;
      return [{ from: 'workspace', file: name, ...file, ...(limit && { limit }) }];
    });
    if (faults.length > 0) {
      return { ok: false, faults };
    }

    const parts: Buffer[] = [];
    try {
      for (let index = 0; index < answer.parts; index++) {
        const part = made.find(({ name }) => name === `${folder}/${index}.tar`);
        if (!part) {
          throw new Error('[exhibit] The sandbox kept back a part of the files');
        }
        const { data } = await request.get<ArrayBuffer>(
          `${baseUrl}/download/${encodeURIComponent(part.storage_session_id)}/${encodeURIComponent(part.id)}`,
          {
            signal,
            headers,
            ...agents,
            responseType: 'arraybuffer',
            maxContentLength: PART_BYTES,
            params: buildCodeEnvIdentityParams({ kind: 'user', id: user.id }),
          },
        );
        parts.push(Buffer.from(data));
      }
    } finally {
      /** Nothing stays of a run without a lasting workspace. */
      if (executionProfile === 'stateful' && answer.parts > 0) {
        await run(`rm -rf -- ${ROOT}/${folder}`, AbortSignal.timeout(CLEANUP_MS)).catch(
          (error: unknown) =>
            logger.warn('[exhibit] A copy stayed in the sandbox', getSafeErrorMetadata(error)),
        );
      }
    }
    const bundle = Buffer.concat(parts);
    const sizes = answer.files.map((file) => ('size' in file ? (file.size ?? 0) : 0));
    if (bundle.length !== sizes.reduce((total, size) => total + size, 0)) {
      throw new Error('[exhibit] The files from the sandbox are not complete');
    }
    let start = 0;
    const copied = wanted.map(({ name, as }, index) => {
      const bytes = bundle.subarray(start, (start += sizes[index]));
      return { path: as ?? baseName(name), content: toContent(bytes) };
    });
    budget.left -= bundle.length;
    return { ok: true, files: copied };
  }

  return async function readWorkspace(
    caller: ArtifactCaller,
    access: WorkspaceAccess,
    wanted: readonly FileReference[],
    budget: ImportBudget,
    { timeoutMs, signal }: { timeoutMs: number; signal?: AbortSignal },
  ): Promise<WorkspaceResult> {
    const end = AbortSignal.timeout(timeoutMs);
    try {
      const either = signal ? AbortSignal.any([signal, end]) : end;
      return await copy(caller, access, wanted, budget, either);
    } catch (error) {
      signal?.throwIfAborted();
      logger.warn('[exhibit] Files could not be copied from the sandbox', {
        ...getSafeErrorMetadata(error),
        timedOut: end.aborted,
      });
      return { ok: false };
    }
  };
}
