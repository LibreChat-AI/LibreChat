import { visualsToSpeech } from '@librechat/chat';
import { parseTextParts } from 'librechat-data-provider';
import type { TMessageContentParts } from 'librechat-data-provider';

/** What a voice reads of a message: its text without the reasoning, and one sentence per visual. */
export const spokenText = (content: TMessageContentParts[] | string = ''): string =>
  visualsToSpeech(typeof content === 'string' ? content : parseTextParts(content, true));
