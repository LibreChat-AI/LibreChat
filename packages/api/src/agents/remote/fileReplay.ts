import type {
  InternalContentPart,
  InternalMessage,
  InternalToolCallPart,
} from '../responses/service';
import type { InputFileContent, InputItem } from '../responses/types';
import type { FileInputHost } from './documents';
import type { DocumentBlock } from '~/types';
import { assertInspectableFileInput } from '~/middleware/modelBoundContent';
import { getFileInputConfig, resolveRemoteInputFiles } from './documents';
import { createPrivateTextCipher } from '~/protection/private/crypto';
import { convertInputToMessages } from '../responses/service';
import { FileInputError } from './documentUrl';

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

function cipher() {
  try {
    return createPrivateTextCipher(process.env.CREDS_KEY ?? '');
  } catch {
    throw new FileInputError(
      'Stored file inputs require a configured deployment credential key. Use store:false for an unstored run.',
      503,
    );
  }
}

/** The converter can group several function calls on one assistant row. Track exact object identity
 * through that conversion instead of interpreting a user-authored filename or placeholder. */
function filePositions(
  input: string | InputItem[],
  digests: ReadonlyMap<object, string>,
  groupAssistantParts = false,
  failedTools?: ReadonlySet<string>,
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
      if (file.type !== 'input_file') continue;
      const marker: DocumentBlock = { type: 'text', text: '' };
      markers.set(file, marker);
      sources.set(marker, file);
    }
  }
  if (!markers.size) return;
  return convertInputToMessages(input, 2, markers, groupAssistantParts, failedTools).map(
    (message) => {
      const positions: Position[] = [];
      const remember = (block: object, part: number, output?: number) => {
        const submitted = sources.get(block);
        if (!submitted) return;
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
      if (Array.isArray(message.content))
        message.content.forEach((block, part) => {
          remember(block, part);
          if ('tool_call' in block && Array.isArray(block.tool_call.output))
            block.tool_call.output.forEach((out, index) => remember(out, part, index));
        });
      return positions;
    },
  );
}

function readPositions(row: Row, owner: Principal, conversationId: string): Position[] {
  if (!row.responseFileReplay) return [];
  const codec = cipher();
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
      const block = row.content[entry.part];
      if (!block) throw Error();
      let placeholder = block;
      if (entry.output !== undefined) {
        if (
          !('tool_call' in block) ||
          !Array.isArray(block.tool_call.output) ||
          !Number.isSafeInteger(entry.output) ||
          entry.output < 0
        )
          throw Error();
        placeholder = block.tool_call.output[entry.output];
      }
      if (
        placeholder?.type !== 'text' ||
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
  digests: Map<object, string>,
) {
  if (!entries.length || !Array.isArray(row.content)) return row.content;
  const content = [...row.content];
  const changedOutputs = new Map<number, InternalContentPart[]>();
  for (const entry of entries) {
    const replacement = resolved?.get(entry.file);
    if (
      !replacement ||
      (entry.file.file_url && (!entry.digest || digests.get(entry.file) !== entry.digest))
    )
      throw new FileInputError('Stored document has changed or is unavailable.', 409);
    if (entry.output === undefined) {
      content[entry.part] = replacement;
      continue;
    }
    const block = content[entry.part] as InternalToolCallPart;
    const output = changedOutputs.get(entry.part) ?? [
      ...(block.tool_call.output as InternalContentPart[]),
    ];
    output[entry.output] = replacement;
    changedOutputs.set(entry.part, output);
  }
  for (const [part, output] of changedOutputs) {
    const block = content[part] as InternalToolCallPart;
    // OpenAI requires every part of a native tool result to use the Responses vocabulary.
    const projected = output.some((p) => p.type === 'input_file')
      ? output.map((p) => {
          if (p.type === 'text') return { type: 'input_text', text: p.text };
          if (
            p.type === 'image_url' &&
            p.image_url &&
            typeof p.image_url === 'object' &&
            'url' in p.image_url
          ) {
            return {
              type: 'input_image',
              image_url: p.image_url.url,
              detail: 'detail' in p.image_url ? p.image_url.detail : undefined,
            };
          }
          return p;
        })
      : output;
    content[part] = { ...block, tool_call: { ...block.tool_call, output: projected } };
  }
  return content;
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
  groupAssistantParts?: boolean;
  failedTools?: ReadonlySet<string>;
}): Promise<{
  submitted: InternalMessage[];
  previousMessages: Omit<H, 'responseFileReplay'>[];
  messages: (T & { responseFileReplay?: string })[];
}> {
  const { input, submitted, chain, history, host, conversationId } = params;
  const replay = history.some((row) => row.responseFileReplay)
    ? history.map((row) => readPositions(row, host.principal, conversationId))
    : [];
  const priorFiles = replay.flatMap((entries) => entries.map(({ file }) => file));
  if (priorFiles.length) assertInspectableFileInput(getFileInputConfig(host)?.filters, priorFiles);
  const digests = new Map<object, string>();
  const combined: string | InputItem[] = priorFiles.length
    ? [
        { role: 'user', content: priorFiles },
        ...(Array.isArray(input) ? input : [{ role: 'user' as const, content: input }]),
      ]
    : input;
  const resolved = await resolveRemoteInputFiles('responses', combined, {
    ...host,
    documentDigests: digests,
  });
  const current = resolved
    ? convertInputToMessages(
        input,
        2,
        resolved,
        params.groupAssistantParts,
        params.failedTools,
      ).map((m, i) => ({
        ...submitted[i],
        content: m.content,
      }))
    : submitted;
  const positions =
    params.store && resolved
      ? filePositions(input, digests, params.groupAssistantParts, params.failedTools)
      : undefined;
  const codec = positions?.some((parts) => parts.length) ? cipher() : undefined;
  return {
    submitted: current,
    previousMessages: priorFiles.length
      ? history.map((row, i) => {
          const { responseFileReplay: _private, ...rest } = row;
          return { ...rest, content: restoredContent(row, replay[i], resolved, digests) };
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
