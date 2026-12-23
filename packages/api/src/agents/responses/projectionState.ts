import type { ResponseReasoningReceipt, RunSummary, Response } from './types';
import { responsePrivateReasoning, responseSummary, responseToolRound } from './types';

export interface ResponseTurnProjectionState {
  reasoning?: ResponseReasoningReceipt[];
  reasoningDisabled?: true;
  rounds?: Array<[itemId: string, callId: string, round: string]>;
  summary?: RunSummary;
}
const maxRounds = 4096;
const maxIdLength = 512;
const maxReceiptChars = 1_024_000;
const maxRoundChars = 512_000;

export function captureResponseProjectionState(
  response: Response,
): ResponseTurnProjectionState | undefined {
  const reasoning = response[responsePrivateReasoning];
  const summary = response[responseSummary];
  const rounds: NonNullable<ResponseTurnProjectionState['rounds']> = [];
  let roundChars = 0;
  for (const item of response.output) {
    if (item.type !== 'function_call' || !item[responseToolRound]) continue;
    const round = item[responseToolRound];
    roundChars += item.id.length + item.call_id.length + round.length;
    if (
      roundChars > maxRoundChars ||
      rounds.length >= maxRounds ||
      [item.id, item.call_id, round].some((id) => !id || id.length > maxIdLength)
    )
      return { reasoningDisabled: true, ...(summary && { summary }) };
    rounds.push([item.id, item.call_id, round]);
  }
  if (reasoning === null || reasoning?.length || rounds.length || summary)
    return {
      ...(reasoning === null && { reasoningDisabled: true }),
      ...(reasoning?.length && { reasoning }),
      ...(rounds.length && { rounds }),
      ...(summary && { summary }),
    };
}

/** Validate private terminal intent against the public output before projecting canonical metadata. */
export function readResponseProjectionState(
  response: Response,
  state?: ResponseTurnProjectionState,
): ResponseReasoningReceipt[] {
  if (state === undefined) return [];
  const invalid = () => new Error('Invalid private response turn projection');
  if (!state || typeof state !== 'object' || Array.isArray(state)) throw invalid();
  const { reasoning = [], rounds = [], reasoningDisabled, summary } = state;
  if (
    !Array.isArray(reasoning) ||
    (reasoningDisabled !== undefined && (reasoningDisabled !== true || reasoning.length > 0)) ||
    reasoning.length > 64 ||
    !Array.isArray(rounds) ||
    rounds.length > maxRounds ||
    (summary !== undefined && !Array.isArray(summary?.part?.content))
  )
    throw invalid();
  const ids = new Set<string>();
  let chars = 0;
  for (const receipt of reasoning) {
    if (
      !receipt ||
      typeof receipt.id !== 'string' ||
      !/^rs_[a-f\d]{32}$/.test(receipt.id) ||
      ids.has(receipt.id) ||
      typeof receipt.encrypted_content !== 'string' ||
      !receipt.encrypted_content.startsWith('lc_reason_1.')
    )
      throw invalid();
    ids.add(receipt.id);
    chars += receipt.encrypted_content.length;
    if (chars > maxReceiptChars) throw invalid();
  }
  if (rounds.length) {
    const tools = new Map(
      response.output.flatMap((item) =>
        item.type === 'function_call' ? [[item.id, item] as const] : [],
      ),
    );
    let roundChars = 0;
    for (const entry of rounds) {
      if (
        !Array.isArray(entry) ||
        entry.length !== 3 ||
        entry.some((id) => typeof id !== 'string' || !id || id.length > maxIdLength)
      )
        throw invalid();
      const [id, callId, round] = entry;
      roundChars += id.length + callId.length + round.length;
      if (roundChars > maxRoundChars) throw invalid();
      const call = tools.get(id);
      if (!call || call.call_id !== callId) throw invalid();
      tools.delete(id);
      call[responseToolRound] = round;
    }
  }
  if (reasoningDisabled) response[responsePrivateReasoning] = null;
  else if (reasoning.length) response[responsePrivateReasoning] = reasoning;
  if (summary) response[responseSummary] = summary;
  return reasoning;
}

/** Compose provider receipts across resumed segments with one budget for the complete response. */
export function composeResponseReasoning(
  previous: Response,
  current: Response,
  result: Response,
): void {
  const left = previous[responsePrivateReasoning];
  const right = current[responsePrivateReasoning];
  const receipts = [...(left ?? []), ...(right ?? [])];
  const isCarrier = (item: Response['output'][number]) =>
    item.type === 'reasoning' && item.encrypted_content?.startsWith('lc_reason_1.');
  let count = receipts.length;
  let chars = receipts.reduce((total, receipt) => total + receipt.encrypted_content.length, 0);
  for (const item of result.output) {
    if (item.type !== 'reasoning' || !isCarrier(item)) continue;
    count++;
    chars += item.encrypted_content!.length;
  }
  if (left === null || right === null || count > 64 || chars > maxReceiptChars) {
    result[responsePrivateReasoning] = null;
    if (count > receipts.length) result.output = result.output.filter((item) => !isCarrier(item));
  } else if (receipts.length) result[responsePrivateReasoning] = receipts;
}

/** The newest summary of a reply written in parts. One that opened a later part covers the calls of
 *  the part before it. */
export function composeResponseSummary(
  previous: Response,
  current: Response,
  result: Response,
): void {
  const summary = current[responseSummary];
  if (!summary) {
    if (previous[responseSummary]) result[responseSummary] = previous[responseSummary];
    return;
  }
  const calls = previous.output.flatMap((item) =>
    item.type === 'function_call' ? [item.call_id] : [],
  );
  const afterCallId = summary.afterCallId ?? calls[calls.length - 1];
  result[responseSummary] = { ...summary, ...(afterCallId && { afterCallId }) };
}
