import type {
  InternalContentPart,
  InternalMessage,
  InternalToolCallPart,
} from '../responses/service';
import type { AdmittedFileSize, FileInputHost, ResolvedInputMediaBlock } from './documents';
import type { InputFileContent, InputImageContent, InputItem } from '../responses/types';
import type { TextBinding, UnlockedText } from '~/protection/private/owner';
import { FileInputError, hasNonPersistableDocumentUrl } from './documentUrl';
import { assertInspectableFileInput } from '~/middleware/modelBoundContent';
import { convertInputToMessages, toToolOutput } from '../responses/service';
import { hasStoredFiles, requireFileText, sealFiles } from './fileCipher';
import { resolveRemoteInputFiles } from './documents';

type StoredMediaPart = InputFileContent | (InputImageContent & { file_id: string });
/** `output` is the place inside the tool output that the part carries. */
type Position = { part: number; output?: number; file: StoredMediaPart; digest?: string };
type Row = InternalMessage & { messageId: string; responseFileReplay?: string };
type Principal = FileInputHost['principal'];

function binding(owner: Principal, conversationId: string, messageId: string): TextBinding {
  return (version) =>
    version === 'v1'
      ? [
          'responses-file-input-v1',
          owner.userId,
          JSON.stringify(owner.tenantId ?? null),
          conversationId,
          messageId,
        ]
      : ['responses-file-input', conversationId, messageId];
}

function toolOutput(
  part: InternalContentPart | InternalToolCallPart | undefined,
): InternalContentPart[] | undefined {
  if (part == null || !('tool_call' in part)) return;
  const { output } = part.tool_call;
  return Array.isArray(output) ? output : undefined;
}

function isStoredMediaPart(part: unknown): part is StoredMediaPart {
  if (!part || typeof part !== 'object') return false;
  const candidate = part as { type?: unknown; file_id?: unknown };
  return (
    candidate.type === 'input_file' ||
    (candidate.type === 'input_image' && typeof candidate.file_id === 'string')
  );
}

/** The converter can group several function calls on one assistant row. Track exact object identity
 * through that conversion instead of interpreting a user-authored filename or placeholder. */
function filePositions(
  input: string | InputItem[],
  resolved: ReadonlyMap<object, ResolvedInputMediaBlock>,
  digests: ReadonlyMap<object, string>,
  leftOut: ReadonlySet<object>,
): Position[][] | undefined {
  if (!Array.isArray(input)) return;
  const markers = new Map<object, ResolvedInputMediaBlock>();
  const sources = new Map<object, StoredMediaPart>();
  for (const item of input) {
    let content;
    if (item.type === 'function_call_output') content = item.output;
    else if ('content' in item) content = item.content;
    if (!Array.isArray(content)) continue;
    for (const file of content) {
      if (!isStoredMediaPart(file) || !resolved.has(file)) continue;
      const marker: ResolvedInputMediaBlock = { type: 'text', text: '' };
      markers.set(file, marker);
      sources.set(marker, file);
    }
  }
  if (!markers.size) return;
  return convertInputToMessages(input, 2, markers).map((message) => {
    const positions: Position[] = [];
    const remember = (block: object, part: number, output?: number) => {
      const submitted = sources.get(block);
      if (!submitted || leftOut.has(submitted)) return;
      if (submitted.type === 'input_image') {
        positions.push({
          part,
          output,
          file: {
            type: 'input_image',
            file_id: submitted.file_id,
            ...(submitted.detail ? { detail: submitted.detail } : {}),
          },
        });
        return;
      }
      // A signed URL in a function result is read for this turn only. Later turns get the filename.
      if (output !== undefined && hasNonPersistableDocumentUrl([{ content: [submitted] }])) return;
      const { file_id, file_data, file_url, filename, detail } = submitted;
      const file: InputFileContent = {
        type: 'input_file',
        file_id,
        file_data,
        file_url,
        filename,
        detail,
      };
      const digest = digests.get(submitted);
      if (file_url && !digest) throw new FileInputError('Remote document verification failed.');
      positions.push({ part, output, file, digest });
    };
    if (!Array.isArray(message.content)) return positions;
    message.content.forEach((block, part) => {
      remember(block, part);
      toolOutput(block)?.forEach((nested, output) => remember(nested, part, output));
    });
    return positions;
  });
}

function readPositions(
  row: Row,
  owner: Principal,
  conversationId: string,
  stored: UnlockedText,
): Position[] {
  if (!row.responseFileReplay) return [];
  try {
    const decoded = JSON.parse(
      stored.open(row.responseFileReplay, binding(owner, conversationId, row.messageId)),
    );
    if (!Array.isArray(decoded) || !Array.isArray(row.content)) throw Error();
    for (const entry of decoded) {
      if (
        !entry?.file ||
        !isStoredMediaPart(entry.file) ||
        !Number.isSafeInteger(entry.part) ||
        entry.part < 0
      )
        throw Error();
      const part = row.content[entry.part];
      const placeholder = entry.output === undefined ? part : toolOutput(part)?.[entry.output];
      const expectedText =
        entry.file.type === 'input_image'
          ? '[Image]'
          : `[File: ${entry.file.filename ?? 'unknown'}]`;
      if (
        placeholder?.type !== 'text' ||
        !('text' in placeholder) ||
        placeholder.text !== expectedText
      )
        throw Error();
    }
    return decoded;
  } catch {
    throw new FileInputError('Stored document input cannot be recovered.', 409);
  }
}

function restoredContent(
  row: Row,
  entries: Position[],
  resolved: ReadonlyMap<object, ResolvedInputMediaBlock> | undefined,
  digests: ReadonlyMap<object, string>,
  leftOut: ReadonlySet<object>,
) {
  if (!entries.length || !Array.isArray(row.content)) return row.content;
  const content = [...row.content];
  for (const { part, output, file, digest } of entries) {
    const replacement = resolved?.get(file);
    // An agent that cannot read a file in a tool result gets its stored placeholder.
    if (!replacement && output !== undefined) continue;
    const fileUrl = file.type === 'input_file' ? file.file_url : undefined;
    const verified = !fileUrl || leftOut.has(file) || digests.get(file) === digest;
    if (!replacement || !verified || (fileUrl && !digest))
      throw new FileInputError('Stored document has changed or is unavailable.', 409);
    if (output === undefined) {
      content[part] = replacement;
      continue;
    }
    const block = content[part];
    const restored = toolOutput(block)?.map((old, i) => (i === output ? replacement : old));
    if (!restored || !('tool_call' in block)) continue;
    content[part] = {
      ...block,
      tool_call: { ...block.tool_call, output: toToolOutput(restored) },
    };
  }
  return content;
}

function filesOf(positions: Position[], nested: boolean): StoredMediaPart[] {
  return positions.flatMap(({ file, output }) => ((output !== undefined) === nested ? [file] : []));
}

/** A single owner/tenant admission pass covers the current turn and every replayed occurrence.
 * Only the canonical input row carries the authenticated envelope, under its ordinary retention. */
export async function prepareStoredResponseFileTurn<T extends Row, H extends Row>(params: {
  input: string | InputItem[];
  submitted: InternalMessage[];
  chain: T[];
  history: H[];
  store: boolean;
  conversationId: string;
  host: FileInputHost;
}): Promise<{
  submitted: InternalMessage[];
  previousMessages: Omit<H, 'responseFileReplay'>[];
  messages: (T & { responseFileReplay?: string })[];
  /** The sizes of the files that API callers sent, now and earlier. */
  files: AdmittedFileSize[];
}> {
  const { input, submitted, chain, history, host, conversationId } = params;
  const { principal, getOwnerText } = host;
  // Begins before the files are read, which takes longer, and is waited for once there is one to store.
  const sealing =
    params.store && hasStoredFiles(input) ? sealFiles(principal.userId, getOwnerText) : undefined;
  sealing?.catch(() => {});
  const sealed = history.flatMap((row) => row.responseFileReplay || []);
  const stored = sealed.length
    ? await requireFileText(principal.userId, getOwnerText).unlock(sealed)
    : undefined;
  const replay = stored
    ? history.map((row) => readPositions(row, principal, conversationId, stored))
    : [];
  const prior = replay.flat();
  const priorFiles = prior.map(({ file }) => file);
  if (priorFiles.length) assertInspectableFileInput(host.req.config?.filters, priorFiles);
  const digests = new Map<object, string>();
  const leftOut = new Set<object>();
  const files: AdmittedFileSize[] = [];
  const combined: string | InputItem[] = priorFiles.length
    ? [
        { role: 'user', content: filesOf(prior, false) },
        { type: 'function_call_output', call_id: '', output: filesOf(prior, true) },
        ...(Array.isArray(input) ? input : [{ role: 'user' as const, content: input }]),
      ]
    : input;
  const resolved = await resolveRemoteInputFiles('responses', combined, {
    ...host,
    documentDigests: digests,
    leftOut,
    admittedFiles: files,
    replayedParts: priorFiles.length ? new Set(priorFiles) : undefined,
  });
  const current = resolved
    ? convertInputToMessages(input, 2, resolved).map((m, i) => ({
        ...submitted[i],
        content: m.content,
      }))
    : submitted;
  const positions =
    params.store && resolved ? filePositions(input, resolved, digests, leftOut) : undefined;
  const seal = positions?.some((parts) => parts.length)
    ? await (sealing ?? sealFiles(principal.userId, getOwnerText))
    : undefined;
  return {
    files,
    submitted: current,
    previousMessages: priorFiles.length
      ? history.map((row, i) => {
          const { responseFileReplay: _private, ...rest } = row;
          return { ...rest, content: restoredContent(row, replay[i], resolved, digests, leftOut) };
        })
      : history,
    messages:
      positions && seal
        ? chain.map((row, i) =>
            positions[i]?.length
              ? {
                  ...row,
                  responseFileReplay: seal(
                    JSON.stringify(positions[i]),
                    binding(principal, conversationId, row.messageId),
                  ),
                }
              : row,
          )
        : chain,
  };
}
