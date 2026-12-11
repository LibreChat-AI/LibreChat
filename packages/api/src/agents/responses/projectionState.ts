import type { ResponseReasoningReceipt } from './reasoning';
import type { Response } from './types';
import { getPrivateResponseReasoning } from './reasoning';
import { responseToolRound } from './types';

export interface ResponseTurnProjectionState {
  reasoning?: ResponseReasoningReceipt[];
  rounds?: Array<[itemId: string, callId: string, round: string]>;
}
const maxRounds = 4096;
const maxIdLength = 512;
const maxReceiptChars = 1_024_000;
const maxRoundChars = 512_000;

export function captureResponseProjectionState(
  response: Response,
): ResponseTurnProjectionState | undefined {
  const reasoning = getPrivateResponseReasoning(response);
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
      return;
    rounds.push([item.id, item.call_id, round]);
  }
  if (reasoning.length || rounds.length)
    return {
      ...(reasoning.length && { reasoning }),
      ...(rounds.length && { rounds }),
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
  const { reasoning = [], rounds = [] } = state;
  if (
    !Array.isArray(reasoning) ||
    reasoning.length > 64 ||
    !Array.isArray(rounds) ||
    rounds.length > maxRounds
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
  return reasoning;
}
