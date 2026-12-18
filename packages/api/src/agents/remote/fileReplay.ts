import type {
  InternalContentPart,
  InternalMessage,
  InternalToolCallPart,
} from '../responses/service';
import type { InputFileContent, InputItem } from '../responses/types';
import type { ResponseFileCipherFactory } from './fileCipher';
import type { FileInputHost } from './documents';
import type { DocumentBlock } from '~/types';
import { FileInputError, hasNonPersistableDocumentUrl } from './documentUrl';
import { assertInspectableFileInput } from '~/middleware/modelBoundContent';
import { convertInputToMessages, toToolOutput } from '../responses/service';
import { requireResponseFileCipher } from './fileCipher';
import { resolveRemoteInputFiles } from './documents';

/** `output` is the place inside the tool output that the part carries. */
type Position = { part: number; output?: number; file: InputFileContent; digest?: string };
type Row = InternalMessage & { messageId: string; responseFileReplay?: string };
type Principal = FileInputHost['principal'];

function binding(owner: Principal, conversationId: string, messageId: string) {
  return [
    'responses-file-input-v1',
    owner.userId,
    JSON.stringify(owner.tenantId ?? null),
    conversationId,
    messageId,
  ];
}

function toolOutput(
  part: InternalContentPart | InternalToolCallPart | undefined,
): InternalContentPart[] | undefined {
  if (part == null || !('tool_call' in part)) return;
  const { output } = part.tool_call;
  return Array.isArray(output) ? output : undefined;
}

/** The converter can group several function calls on one assistant row. Track exact object identity
 * through that conversion instead of interpreting a user-authored filename or placeholder. */
function filePositions(
  input: string | InputItem[],
  resolved: ReadonlyMap<object, DocumentBlock>,
  digests: ReadonlyMap<object, string>,
  leftOut: ReadonlySet<object>,
): Position[][] | undefined {
  if (!Array.isArray(input)) return;
  const markers = new Map<object, DocumentBlock>();
  const sources = new Map<object, InputFileContent>();
  for (const item of input) {
    let content;
    if (item.type === 'function_call_output') content = item.output;
    else if ('content' in item) content = item.content;
    if (!Array.isArray(content)) continue;
    for (const file of content) {
      if (file.type !== 'input_file' || !resolved.has(file)) continue;
      const marker: DocumentBlock = { type: 'text', text: '' };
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
  getFileCipher?: ResponseFileCipherFactory,
): Position[] {
  if (!row.responseFileReplay) return [];
  const codec = requireResponseFileCipher(getFileCipher);
  try {
    const decoded = JSON.parse(
      codec.open(row.responseFileReplay, binding(owner, conversationId, row.messageId)),
    );
    if (!Array.isArray(decoded) || !Array.isArray(row.content)) throw Error();
    for (const entry of decoded) {
      if (
        !entry?.file ||
        entry.file.type !== 'input_file' ||
        !Number.isSafeInteger(entry.part) ||
        entry.part < 0
      )
        throw Error();
      const part = row.content[entry.part];
      const placeholder = entry.output === undefined ? part : toolOutput(part)?.[entry.output];
      if (
        placeholder?.type !== 'text' ||
        !('text' in placeholder) ||
        placeholder.text !== `[File: ${entry.file.filename ?? 'unknown'}]`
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
  resolved: ReadonlyMap<object, DocumentBlock> | undefined,
  digests: ReadonlyMap<object, string>,
  leftOut: ReadonlySet<object>,
) {
  if (!entries.length || !Array.isArray(row.content)) return row.content;
  const content = [...row.content];
  for (const { part, output, file, digest } of entries) {
    const replacement = resolved?.get(file);
    // An agent that cannot read a file in a tool result gets its stored placeholder.
    if (!replacement && output !== undefined) continue;
    const verified = !file.file_url || leftOut.has(file) || digests.get(file) === digest;
    if (!replacement || !verified || (file.file_url && !digest))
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

function filesOf(positions: Position[], nested: boolean): InputFileContent[] {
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
}> {
  const { input, submitted, chain, history, host, conversationId } = params;
  const replay = history.some((row) => row.responseFileReplay)
    ? history.map((row) => readPositions(row, host.principal, conversationId, host.getFileCipher))
    : [];
  const prior = replay.flat();
  const priorFiles = prior.map(({ file }) => file);
  if (priorFiles.length) assertInspectableFileInput(host.req.config?.filters, priorFiles);
  const digests = new Map<object, string>();
  const leftOut = new Set<object>();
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
  const codec = positions?.some((parts) => parts.length)
    ? requireResponseFileCipher(host.getFileCipher)
    : undefined;
  return {
    submitted: current,
    previousMessages: priorFiles.length
      ? history.map((row, i) => {
          const { responseFileReplay: _private, ...rest } = row;
          return { ...rest, content: restoredContent(row, replay[i], resolved, digests, leftOut) };
        })
      : history,
    messages:
      positions && codec
        ? chain.map((row, i) =>
            positions[i]?.length
              ? {
                  ...row,
                  responseFileReplay: codec.seal(
                    JSON.stringify(positions[i]),
                    binding(host.principal, conversationId, row.messageId),
                  ),
                }
              : row,
          )
        : chain,
  };
}
