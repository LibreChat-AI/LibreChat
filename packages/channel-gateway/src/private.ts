import { isPublicRun } from 'librechat-data-provider';
import type { ChannelRunView } from 'librechat-data-provider';
import type { SlackBlocks } from './slack';
import { artifactParts, chunkLimit, durableSlackMessage, escapeSlackText } from './render';
import { truncateCodePoints } from './shortcuts';
import { ABOUT_BYTES } from './notice';

/** The button under a private answer that sends it to everyone in the thread. */
export const POST_ACTION = 'channel_run_post';

/** How long a private run works before its person is told so, unless they heard of it already. */
export const QUIET_MS = 10_000;
const MAX_FILE_NAMES = 1500;
/** The most the lines around an answer can take: those under it, and the one above it in a direct
 * message. A fixed amount, so that they stay in the same message when they are drawn again with
 * other words. An answer without them has at most `chunkLimit`, which leaves room for the one above. */
const FRAME_BYTES = 8000 + ABOUT_BYTES;

export const PRIVATE_TEXTS = {
  first:
    'This agent works with your own access, so only you will see the answer. You can post it for everyone afterwards.',
  working: 'Working on it. Only you will see the answer.',
  stopped: 'This needs your own access. Ask again and only you will see the answer.',
  uncertain:
    'Slack did not say whether your answer was posted. Look in the thread before you post it yourself.',
};

/** What the person reads instead of an answer that Slack does not take in any form. */
export const tooLong = (appTitle: string): string =>
  `This answer is too long for Slack. It is in your ${appTitle} chats.`;

/** What the person reads when they lost the agent before an answer they posted was sent. */
export const accessLost = (appTitle: string): string =>
  `You cannot use this agent here any more, so the answer was not posted. It is still in your ${appTitle} chats.`;

/** What the person reads when an answer they posted did not arrive. */
export const postFailed = (appTitle: string): string =>
  `Your answer could not be posted in the channel. It is still in your ${appTitle} chats.`;

/** What the person reads when an older server stopped a held run during an update. */
export const updateStopped = (appTitle: string): string =>
  `This answer was stopped while ${appTitle} was being updated. Some steps may already be done. Send your message again if you still need an answer.`;

export interface PrivateMessage {
  text: string;
  blocks?: SlackBlocks;
}

/** Whether everybody in the channel may read of this run. Anything unclear counts as no. */
export const isHidden = (run: ChannelRunView): boolean => !isPublicRun(run);

/** How far the answer is on its way to the channel, or the files that can no longer go with it. */
export type PostState = 'posting' | 'posted' | 'failed' | { missing: string[] };

const READERS = {
  private: 'Only you see this.',
  posting: 'This is being posted for everyone.',
  posted: 'You chose to post this for everyone.',
  failed: 'This was not posted.',
};

const join = (names: string[]): string => truncateCodePoints([...names.join(', ')], MAX_FILE_NAMES);

/** What the person reads when files of an answer they posted stayed behind. */
export const filesLeft = (names: string[]): string =>
  `Your answer was posted without ${join(names)}, which could not be sent.`;

function fileNames(run: ChannelRunView, state?: PostState): string | undefined {
  if (typeof state === 'object') {
    const [verb, pronoun] = state.missing.length === 1 ? ['is', 'it'] : ['are', 'them'];
    return `Not posted yet: ${join(state.missing)} ${verb} not available any more. You can post the answer without ${pronoun}.`;
  }
  const names = artifactParts(run).map((part) => part.text);
  if (!names.length) return undefined;
  const [title, pronoun] = names.length === 1 ? ['File', 'it'] : ['Files', 'them'];
  return `${title}: ${join(names)}.${state ? '' : ` You get ${pronoun} here when you post the answer.`}`;
}

/**
 * The answer as its person alone sees it: the messages that Post here would send, without the
 * buttons that ask about a posted one, then what the files are, who reads it, and the button.
 */
export function privateAnswer(
  run: ChannelRunView,
  appTitle: string,
  state?: PostState,
): PrivateMessage[] {
  const { plan, snapshot } = run;
  if (!plan || !snapshot) throw new Error('Private answer is not planned');
  const messages: PrivateMessage[] = [];
  for (const part of plan.parts) {
    if (part.kind !== 'message' || !part.required) continue;
    const { text, blocks } = durableSlackMessage(part, plan.rendererVersion);
    const kept = blocks?.filter(({ type }) => type !== 'actions' && type !== 'context_actions');
    if (kept?.length) messages.push({ text, blocks: kept });
    else if (!blocks) messages.push({ text });
  }
  const withoutFiles = typeof state === 'object';
  const chats = snapshot.responseId ? ` It is also in your ${appTitle} chats.` : '';
  const lines = [
    fileNames(run, state),
    READERS[withoutFiles || !state ? 'private' : state] + chats,
  ].filter((line) => line !== undefined);
  const footer: SlackBlocks = lines.map((line) => ({
    type: 'context',
    elements: [{ type: 'plain_text', text: line }],
  }));
  if (snapshot.status === 'completed' && (withoutFiles || !state))
    footer.push({
      type: 'actions',
      elements: [
        {
          type: 'button',
          text: { type: 'plain_text', text: withoutFiles ? 'Post without files' : 'Post here' },
          action_id: POST_ACTION,
          value: JSON.stringify({
            runId: run.runId,
            revision: run.revision,
            ...(withoutFiles && { withoutFiles }),
          }),
        },
      ],
    });
  const text = escapeSlackText(lines.join('\n'));
  const last = messages[messages.length - 1];
  // A stored message has at most 40 blocks of the 50 that Slack takes, so these always fit.
  if (last?.blocks && Buffer.byteLength(last.text) + FRAME_BYTES <= chunkLimit) {
    last.blocks = [...last.blocks, ...footer];
    last.text += `\n\n${text}`;
  } else messages.push({ text, blocks: footer });
  return messages;
}
