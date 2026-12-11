import { z } from 'zod';
import type { InputContent, InputItem, ResponseRequest } from '../responses/types';
import { restoreReasoning } from './reasoning';

const text = z.object({ type: z.literal('text'), text: z.string().min(1) }).strict();
const base64 = z
  .object({
    type: z.literal('base64'),
    media_type: z.string().min(1),
    data: z.string().min(1),
  })
  .strict();
const url = z.object({ type: z.literal('url'), url: z.string().url() }).strict();
const owned = z.object({ type: z.literal('file'), file_id: z.string().min(1) }).strict();
const image = z
  .object({
    type: z.literal('image'),
    source: z.union([
      base64.extend({ media_type: z.enum(['image/jpeg', 'image/png', 'image/gif', 'image/webp']) }),
      url,
    ]),
  })
  .strict();
const document = z
  .object({
    type: z.literal('document'),
    source: z.union([
      base64.extend({ media_type: z.literal('application/pdf') }),
      url,
      owned,
      z
        .object({
          type: z.literal('text'),
          media_type: z.literal('text/plain'),
          data: z.string().min(1),
        })
        .strict(),
    ]),
    title: z.string().min(1).optional(),
  })
  .strict();
const inputPart = z.discriminatedUnion('type', [text, image, document]);
const redacted = z
  .object({ type: z.literal('redacted_thinking'), data: z.string().min(1).max(1_400_000) })
  .strict();
const toolUse = z
  .object({
    type: z.literal('tool_use'),
    id: z.string().min(1),
    name: z.string().min(1),
    input: z.record(z.string(), z.unknown()),
  })
  .strict();
const toolResult = z
  .object({
    type: z.literal('tool_result'),
    tool_use_id: z.string().min(1),
    content: z.union([z.string(), z.array(inputPart)]).optional(),
    is_error: z.boolean().optional(),
  })
  .strict();
const name = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const tool = z
  .object({
    name,
    description: z.string().optional(),
    input_schema: z.object({ type: z.literal('object') }).passthrough(),
  })
  .strict();
const choice = z.discriminatedUnion('type', [
  z.object({ type: z.literal('auto'), disable_parallel_tool_use: z.boolean().optional() }).strict(),
  z.object({ type: z.literal('any'), disable_parallel_tool_use: z.boolean().optional() }).strict(),
  z
    .object({ type: z.literal('tool'), name, disable_parallel_tool_use: z.boolean().optional() })
    .strict(),
  z.object({ type: z.literal('none') }).strict(),
]);
export type MessagesChoice =
  | { type: 'auto' | 'any'; disable_parallel_tool_use?: boolean }
  | { type: 'tool'; name: string; disable_parallel_tool_use?: boolean }
  | { type: 'none' };
export interface MessagesControls {
  orderedToolTurn?: boolean;
  choice?: MessagesChoice;
  failedTools: Set<string>;
}
const request = z
  .object({
    model: z.string().min(1),
    max_tokens: z.number().int().positive().safe(),
    messages: z
      .array(
        z.discriminatedUnion('role', [
          z
            .object({
              role: z.literal('user'),
              content: z.union([
                z.string().min(1),
                z.array(z.union([inputPart, toolResult])).min(1),
              ]),
            })
            .strict(),
          z
            .object({
              role: z.literal('assistant'),
              content: z.union([
                z.string().min(1),
                z.array(z.union([text, toolUse, redacted])).min(1),
              ]),
            })
            .strict(),
        ]),
      )
      .min(1),
    system: z.union([z.string(), z.array(text)]).optional(),
    stream: z.boolean().optional(),
    store: z.boolean().optional(),
    tools: z.array(tool).optional(),
    tool_choice: choice.optional(),
    temperature: z.number().min(0).max(1).optional(),
  })
  .strict();

function part(block: z.infer<typeof inputPart>): InputContent {
  if (block.type === 'text') return { type: 'input_text', text: block.text };
  const source = block.source;
  if (block.type === 'image') {
    const src = block.source;
    return {
      type: 'input_image',
      image_url: src.type === 'url' ? src.url : `data:${src.media_type};base64,${src.data}`,
    };
  }
  if (source.type === 'file') return { type: 'input_file', file_id: source.file_id };
  if (source.type === 'url')
    return {
      type: 'input_file',
      file_url: source.url,
      ...(block.title && { filename: block.title }),
    };
  const media = source.media_type;
  return {
    type: 'input_file',
    filename: block.title ?? (media === 'application/pdf' ? 'document.pdf' : 'document.txt'),
    file_data: `data:${media};base64,${source.type === 'text' ? Buffer.from(source.data).toString('base64') : source.data}`,
  };
}

/** Convert only supported fields. Rejected fields must never silently alter a turn's meaning. */
export function readAnthropicMessages(
  value: unknown,
  controls?: MessagesControls,
): ResponseRequest {
  const result = request.safeParse(value);
  if (!result.success) {
    const issue = result.error.issues[0];
    // Validation errors must never echo user content, tool arguments or credentials.
    throw new TypeError(
      `Invalid or unsupported Messages field at ${issue.path.join('.') || 'request'}.`,
    );
  }
  const body = result.data;
  const selected = body.tool_choice;
  if (
    (selected?.type === 'any' && !body.tools?.length) ||
    (selected?.type === 'tool' && !body.tools?.some((t) => t.name === selected.name))
  )
    throw new TypeError('tool_choice requires a matching declared tool.');
  if (controls) controls.choice = selected;
  const input: InputItem[] = [];
  if (body.system != null) {
    const system = Array.isArray(body.system)
      ? body.system.map((b) => b.text).join('\n\n')
      : body.system;
    if (system) input.push({ role: 'system', content: system });
  }
  const outstanding = new Set<string>();
  for (const { role, content } of body.messages) {
    const blocks =
      typeof content === 'string' ? [{ type: 'text' as const, text: content }] : content;
    if (role === 'assistant') {
      if (outstanding.size) throw new TypeError('Missing tool_result for preceding tool_use.');
      let assistantText: Array<{
        type: 'output_text';
        text: string;
        annotations: [];
        logprobs: [];
      }> = [];
      for (const b of blocks) {
        if (b.type === 'text') {
          if (outstanding.size && controls) controls.orderedToolTurn = true;
          assistantText.push({ type: 'output_text', text: b.text, annotations: [], logprobs: [] });
          continue;
        }
        if (assistantText.length) {
          input.push({ role, content: assistantText });
          assistantText = [];
        }
        if (b.type === 'redacted_thinking') {
          input.push(restoreReasoning(b.data));
          continue;
        }
        if (b.type !== 'tool_use') throw new TypeError('Unsupported assistant content.');
        if (outstanding.has(b.id)) throw new TypeError('Duplicate tool_use ID.');
        outstanding.add(b.id);
        input.push({
          type: 'function_call',
          call_id: b.id,
          name: b.name,
          arguments: JSON.stringify(b.input),
        });
      }
      if (assistantText.length) input.push({ role, content: assistantText });
    } else {
      const user: InputContent[] = [];
      for (const b of blocks) {
        if (b.type === 'tool_use' || b.type === 'redacted_thinking')
          throw new TypeError('Unsupported user content.');
        if (b.type === 'tool_result') {
          if (user.length || !outstanding.delete(b.tool_use_id))
            throw new TypeError('Unexpected or misplaced tool_result.');
          if (b.is_error) controls?.failedTools.add(b.tool_use_id);
          input.push({
            type: 'function_call_output',
            call_id: b.tool_use_id,
            output: Array.isArray(b.content) ? b.content.map(part) : (b.content ?? ''),
          });
        } else user.push(part(b));
      }
      if (outstanding.size) throw new TypeError('Missing tool_result for preceding tool_use.');
      if (user.length) input.push({ role, content: user });
    }
  }
  if (outstanding.size) throw new TypeError('Missing tool_result for preceding tool_use.');
  return {
    model: body.model,
    input,
    store: body.store ?? false,
    max_output_tokens: body.max_tokens,
    include: ['reasoning.encrypted_content'],
    ...(body.stream != null && { stream: body.stream }),
    ...(body.temperature != null && { temperature: body.temperature }),
    ...(body.tools && {
      tools: body.tools.map((t) => ({
        type: 'function',
        name: t.name,
        ...(t.description != null && { description: t.description }),
        parameters: t.input_schema,
      })),
    }),
  };
}
