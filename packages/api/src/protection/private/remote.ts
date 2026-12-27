import type { Request, RequestHandler, Response } from 'express';
import type { ProtectionFinding } from '../types';
import type { UserTextKeyOptions } from './keys';
import type { TextPolicy } from './redact';
import { createWriterKeys, findPrivateTexts, messageText, replacesText } from './redact';
import { contentFilterBlockResponse } from '../../middleware/contentFilter';
import { inspectContent } from '../runtime';
import { withArticle } from '../label';

/** How many values were replaced in the caller's text. Absent where there was none. */
export const REDACTIONS_HEADER = 'X-LibreChat-Redactions';

type RemoteRequest = Request & { user?: { id?: string }; apiKeyBound?: boolean };
type Fields = Record<string, unknown>;

export interface RemoteTextRedaction {
  /** `messages` of Chat Completions. */
  completions: RequestHandler;
  /** `input` of the Responses API, before a background response is stored. */
  responses: RequestHandler;
  /** `input` of an event. What it cannot replace is left to the filters behind it. */
  events: RequestHandler;
  /** The message of another agent. Throws a `RefusedText` where it may not go on. */
  message(req: Request, text: string): Promise<string>;
}

/** Text with something in it that had to be replaced and could not be. */
export class RefusedText extends Error {
  constructor(readonly finding: ProtectionFinding) {
    super('Private details could not be replaced.');
    this.name = 'RefusedText';
  }
}

/** One text of the caller, and where it is in the request. */
interface Slot {
  readonly holder: Fields;
  readonly key: string;
  readonly text: string;
}

const TEXT_PARTS = new Set<unknown>(['text', 'input_text', 'output_text']);

/** Without digits, so that no rule for numbers finds something in a marker. 64 bits of the digest. */
const toLetters = (hex: string): string =>
  Array.from(hex.slice(0, 16), (digit) => String.fromCharCode(97 + parseInt(digit, 16))).join('');

const isFields = (value: unknown): value is Fields =>
  value != null && typeof value === 'object' && !Array.isArray(value);

function readSlot(holder: Fields, key: string): Slot[] {
  const text = holder[key];
  return typeof text === 'string' ? [{ holder, key, text }] : [];
}

/** The text a person wrote: one string, or the text of the messages with the role `user`. */
function readTexts(body: Fields, field: string): Slot[] {
  const value = body[field];
  if (!Array.isArray(value)) return readSlot(body, field);
  return value.flatMap((message: unknown) => {
    if (!isFields(message) || message.role !== 'user') return [];
    if (!Array.isArray(message.content)) return readSlot(message, 'content');
    return message.content.flatMap((part: unknown) =>
      isFields(part) && TEXT_PARTS.has(part.type) ? readSlot(part, 'text') : [],
    );
  });
}

/** The answer that these routes give for text that a filter blocks. */
function refuse(res: Response, type: string, { finding }: RefusedText): void {
  const legacy = finding.detectorId === 'legacy-pattern';
  const { message, error } = contentFilterBlockResponse(finding);
  res.status(400).json({
    error: {
      message: legacy
        ? `Message contains ${withArticle(finding.label)}. Remove it and try again.`
        : message,
      type,
      param: null,
      code: legacy ? 'message_filter_pii_block' : error,
    },
  });
}

/**
 * Replaces what `redact` finds in the text that a caller of the API sends, before anything stores
 * the request, hands it over or sends it on. A value has the same marker in every request of the
 * same person: a history that is sent again reads the same, and a repeated request is a repeated
 * one. No original is kept, as the caller has it.
 *
 * The key of a Slack connection sends what its message record holds, and the two are compared once
 * the response is stored. Such a request is left as it is, and the filters behind this step refuse
 * what they find in it.
 */
export function createRemoteTextRedaction(
  options: UserTextKeyOptions & {
    getFilters(req: Request): TextPolicy['filters'];
    getLegacyPii(req: Request): TextPolicy['legacyPii'];
  },
): RemoteTextRedaction {
  const readKey = createWriterKeys(options);

  /** Returns how many values were replaced. Throws where one is left that cannot be. */
  async function redact(req: RemoteRequest, holder: Fields, field: string): Promise<number> {
    const policy = { filters: options.getFilters(req), legacyPii: options.getLegacyPii(req) };
    if (!replacesText(policy) || req.apiKeyBound) return 0;
    const slots = readTexts(holder, field);
    const texts = slots.map(({ text }) => text);
    try {
      const found = findPrivateTexts(texts, policy);
      if (!found) return 0;
      const { cipher } = await readKey(req.user?.id ?? '');
      const written = found.write(
        ({ type, value }) => `[${type}_1_${toLetters(cipher.revision(['value', type, value]))}]`,
      );
      slots.forEach(({ holder: part, key }, index) => {
        part[key] = written[index];
      });
      return found.replacements;
    } catch {
      /* Too long, too many or no key. That matters only where there is something to replace. */
      const finding = inspectContent(texts.map(messageText), policy);
      if (finding == null) return 0;
      throw new RefusedText(finding);
    }
  }

  const entry =
    (field: string, type?: string): RequestHandler =>
    async (req, res, next) => {
      try {
        const replacements = isFields(req.body) ? await redact(req, req.body, field) : 0;
        if (replacements > 0) res.setHeader(REDACTIONS_HEADER, String(replacements));
      } catch (error) {
        if (!(error instanceof RefusedText)) throw error;
        if (type) return refuse(res, type, error);
      }
      next();
    };

  return {
    completions: entry('messages', 'invalid_request_error'),
    responses: entry('input', 'invalid_request'),
    events: entry('input'),
    async message(req, text) {
      const holder = { text };
      await redact(req, holder, 'text');
      return holder.text;
    },
  };
}
