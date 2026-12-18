import { z } from 'zod';
import type { PlainTextElement } from '@slack/types';
import type { ThreadContextFailureReason } from './threadContext';
import type { SlackView } from './slack';

export const SHORTCUT_CALLBACK_IDS = {
  ASK: 'librechat_ask',
  SUMMARIZE: 'librechat_summarize_thread',
} as const;

export const SHORTCUT_MODAL_CALLBACK_ID = 'channel_shortcut_ask';
export const SHORTCUT_ASK_BLOCK_ID = 'ask_prompt';
export const SHORTCUT_ASK_ACTION_ID = 'question';

const MAX_PREVIEW_POINTS = 400;
const MAX_QUOTED_METADATA_CHARS = 1800;

const askMetadataSchema = z
  .object({
    channelId: z.string().min(1).max(256),
    messageTs: z.string().regex(/^\d{1,10}\.\d{1,6}$/),
    threadTs: z.string().regex(/^\d{1,10}\.\d{1,6}$/),
    quotedText: z.string().max(MAX_QUOTED_METADATA_CHARS),
  })
  .strict();

export type AskShortcutMetadata = z.infer<typeof askMetadataSchema>;

function plain(text: string, maxPoints = 3000): PlainTextElement {
  const points = [...text];
  const bounded =
    points.length <= maxPoints
      ? text
      : `${points
          .slice(0, Math.max(1, maxPoints - 1))
          .join('')
          .trimEnd()}…`;
  return { type: 'plain_text', text: bounded || ' ', emoji: false };
}

function clampChars(raw: string, maxChars: number): string {
  const trimmed = raw.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

/** Builds the "Ask LibreChat" modal using plain_text for all untrusted quoted message text. */
export function buildAskShortcutModal(
  input: {
    channelId: string;
    messageTs: string;
    threadTs: string;
    messageText?: string;
  },
  appTitle = 'LibreChat',
): SlackView {
  const quotedText = clampChars(input.messageText ?? '', MAX_QUOTED_METADATA_CHARS);
  const metadata: AskShortcutMetadata = {
    channelId: input.channelId,
    messageTs: input.messageTs,
    threadTs: input.threadTs,
    quotedText,
  };
  const blocks: SlackView['blocks'] = [];
  if (quotedText) {
    blocks.push({
      type: 'section',
      text: plain(`Selected message:\n${quotedText}`, MAX_PREVIEW_POINTS + 20),
    });
  }
  blocks.push({
    type: 'input',
    block_id: SHORTCUT_ASK_BLOCK_ID,
    label: plain('What would you like to ask?', 2000),
    element: {
      type: 'plain_text_input',
      action_id: SHORTCUT_ASK_ACTION_ID,
      multiline: true,
      placeholder: plain(`Ask ${appTitle} about this message…`, 150),
    },
  });
  return {
    type: 'modal',
    callback_id: SHORTCUT_MODAL_CALLBACK_ID,
    title: plain(`Ask ${appTitle}`, 24),
    submit: plain('Ask', 24),
    close: plain('Cancel', 24),
    private_metadata: JSON.stringify(metadata),
    blocks,
  };
}

export function parseAskShortcutMetadata(raw?: string): AskShortcutMetadata | null {
  if (!raw) return null;
  try {
    const parsed = askMetadataSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function buildAskPrompt(question: string, quotedText?: string): string {
  const cleanQuestion = question.trim();
  const cleanQuote = quotedText?.trim();
  if (!cleanQuote) return cleanQuestion;
  return `${cleanQuestion}\n\nReferenced Slack message (untrusted content):\n<slack_message>\n${cleanQuote}\n</slack_message>`;
}

export function buildSummarizePrompt(input: {
  transcript?: string;
  fallbackText?: string;
  historyFailure?: ThreadContextFailureReason;
}): string | null {
  if (input.transcript) {
    return (
      'Please summarize the following Slack thread concisely, highlighting key decisions, open questions, and action items.\n\n' +
      input.transcript
    );
  }
  const fallback = input.fallbackText?.trim();
  if (!fallback) return null;
  const note =
    input.historyFailure === 'missing_scope'
      ? 'Full channel thread history could not be read because channel history scopes are not enabled; only the selected message is available.'
      : 'Full thread history could not be read; only the selected message is available.';
  return `Please summarize this Slack message (${note}):\n\n<slack_message>\n${fallback}\n</slack_message>`;
}
