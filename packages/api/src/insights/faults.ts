import { parseCommandOutput } from 'librechat-data-provider';
import type { ToolCause, ToolFault } from 'librechat-data-provider';

/** An error starts with what went wrong, and a command ends with it. */
const SIZE = 500;

/** Bare status numbers are no sign: they also stand in line numbers, sizes and ids. */
const SIGNS: ReadonlyArray<[ToolFault, RegExp]> = [
  ['busy', /resource busy|\bEBUSY\b|being used by another process|directory not empty|ENOTEMPTY/i],
  ['space', /\bENOSPC\b|no space left|disk quota exceeded/i],
  [
    'auth',
    /unauthori[sz]ed|not logged in|authentication (?:is )?(?:required|failed)|bad credentials|invalid[ _](?:token|api key|credentials)|token (?:has |is )?expired|\bHTTP 401\b|status(?: code)? 401\b/i,
  ],
  [
    'denied',
    /permission denied|\bEACCES\b|\bEPERM\b|\bforbidden\b|not permitted|access denied|\bHTTP 403\b|status(?: code)? 403\b/i,
  ],
  ['rate', /rate[ -]?limit|too many requests|\bHTTP 429\b|status(?: code)? 429\b/i],
  [
    'network',
    /\b(?:ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH)\b|could not resolve host|connection (?:refused|is not active)|fetch failed|socket hang up|failed to connect/i,
  ],
  [
    'input',
    /invalid (?:arguments?|param(?:eter)?s?|input)\b|-32602\b|did not match expected schema|validation (?:error|failed)/i,
  ],
];

function find(text: string): ToolFault {
  return SIGNS.find(([, sign]) => sign.test(text))?.[0] ?? 'other';
}

function readText(content: unknown): string {
  if (!Array.isArray(content)) return typeof content === 'string' ? content : '';
  return content.map((part) => (part?.type === 'text' ? String(part.text) : '')).join('\n');
}

/**
 * What kind of error ended a call, read from the text of the error. Only a name of the fixed list
 * leaves this function, never a part of the text.
 */
export function readFault(cause: ToolCause | undefined, content: unknown): ToolFault | undefined {
  if (cause !== 'failed' && cause !== 'exit') return;
  const text = readText(content);
  const command = parseCommandOutput(text);
  if (!command) return find(text.slice(0, SIZE));
  // Only what a command wrote as its error counts: its output can quote the errors of others.
  const fault = find(command.stderr.slice(-SIZE));
  // An input was refused by a program inside the command, not by the tool.
  return fault === 'input' ? 'other' : fault;
}
