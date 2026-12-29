import type { Agents, ToolCause, ToolRating, TResponseUsage } from 'librechat-data-provider';
import type { IAgentEventActorContextMeta } from '@librechat/data-schemas';
import type { ResponseReasoningReceipt, ForwardedCall, RunSummary, Response } from './types';
import type { GoogleThoughtSignatures } from '~/endpoints/google/signatures';
import type { SubagentBuffer } from '../aggregation';
import type { UsageRecord } from '../meter';
import {
  responseCauses,
  responseRatings,
  responseSummary,
  responseSubagents,
  responseToolRound,
  responseSignatures,
  responseContextMeta,
  responseForwards,
  responseInputs,
  responseCacheReset,
  responseUsageRecord,
  responsePrivateReasoning,
} from './types';
import { normalizeContextMeta } from '../contextMeta';
import { joinSubagentBuffers } from '../aggregation';

export interface ResponseTurnProjectionState {
  reasoning?: ResponseReasoningReceipt[];
  reasoningDisabled?: true;
  rounds?: Array<[itemId: string, callId: string, round: string]>;
  summary?: RunSummary;
  subagents?: Array<[callId: string, buffer: SubagentBuffer]>;
  causes?: Array<[callId: string, cause: ToolCause]>;
  ratings?: Array<[callId: string, rating: ToolRating]>;
  forwards?: Array<[callId: string, call: ForwardedCall]>;
  inputs?: Array<[callId: string, inputs: Agents.ToolInputRecord[]]>;
  contextMeta?: IAgentEventActorContextMeta;
  signatures?: GoogleThoughtSignatures;
  usage?: UsageRecord;
  cacheReset?: string[];
}
const maxRounds = 4096;
const maxIdLength = 512;
const maxReceiptChars = 1_024_000;
const maxRoundChars = 512_000;
/** A pause stores this twice in one database document, which holds at most 16 MB. */
const maxSubagentChars = 2_000_000;
const maxSignatureChars = 1_000_000;

/** The children of a run as a response is stored with them. The reply matters more than what they
 *  did: one that no longer fits is named, without its content. */
function captureSubagents(response: Response): ResponseTurnProjectionState['subagents'] {
  let chars = 0;
  return Array.from(response[responseSubagents] ?? [], ([callId, buffer]) => {
    const size = JSON.stringify(buffer).length;
    if (chars + size > maxSubagentChars) return [callId, { ...buffer, contentParts: [] }];
    chars += size;
    return [callId, buffer];
  });
}

/** An answer without its signatures still continues: Gemini reads its calls as another model's. */
const fitsSignatures = (signatures: GoogleThoughtSignatures): boolean =>
  JSON.stringify(signatures).length <= maxSignatureChars;

export function captureResponseProjectionState(
  response: Response,
): ResponseTurnProjectionState | undefined {
  const reasoning = response[responsePrivateReasoning];
  const summary = response[responseSummary];
  const subagents = captureSubagents(response);
  const causes = [...(response[responseCauses] ?? [])];
  const ratings = [...(response[responseRatings] ?? [])];
  const forwards = [...(response[responseForwards] ?? [])];
  const inputs = [...(response[responseInputs] ?? [])];
  const contextMeta = response[responseContextMeta];
  const signatures = response[responseSignatures];
  const usage = response[responseUsageRecord];
  const cacheReset = response[responseCacheReset];
  const kept = {
    ...(summary && { summary }),
    ...(subagents?.length && { subagents }),
    ...(causes.length && { causes }),
    ...(ratings.length && { ratings }),
    ...(forwards.length && { forwards }),
    ...(inputs.length && { inputs }),
    ...(contextMeta && { contextMeta }),
    ...(signatures && fitsSignatures(signatures) && { signatures }),
    ...(usage && { usage }),
    ...(cacheReset && { cacheReset }),
  };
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
      return { reasoningDisabled: true, ...kept };
    rounds.push([item.id, item.call_id, round]);
  }
  if (reasoning === null || reasoning?.length || rounds.length || Object.keys(kept).length)
    return {
      ...(reasoning === null && { reasoningDisabled: true }),
      ...(reasoning?.length && { reasoning }),
      ...(rounds.length && { rounds }),
      ...kept,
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
  const {
    reasoning = [],
    rounds = [],
    reasoningDisabled,
    summary,
    subagents = [],
    causes = [],
    ratings = [],
    forwards = [],
    inputs = [],
    signatures,
    usage,
    cacheReset,
  } = state;
  const contextMeta = normalizeContextMeta(state.contextMeta);
  if (
    !Array.isArray(reasoning) ||
    (reasoningDisabled !== undefined && (reasoningDisabled !== true || reasoning.length > 0)) ||
    reasoning.length > 64 ||
    !Array.isArray(rounds) ||
    rounds.length > maxRounds ||
    (summary !== undefined && !Array.isArray(summary?.part?.content)) ||
    !Array.isArray(causes) ||
    !Array.isArray(ratings) ||
    !Array.isArray(forwards) ||
    forwards.some((entry) => !entry?.[0] || typeof entry[1]?.dispatched?.name !== 'string') ||
    !Array.isArray(inputs) ||
    inputs.some((entry) => !entry?.[0] || !Array.isArray(entry[1])) ||
    (signatures !== undefined && (signatures === null || typeof signatures !== 'object')) ||
    (usage !== undefined && (usage === null || typeof usage !== 'object')) ||
    (cacheReset !== undefined && !Array.isArray(cacheReset)) ||
    !Array.isArray(subagents) ||
    subagents.some((entry) => !entry?.[0] || !Array.isArray(entry[1]?.contentParts))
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
  if (subagents.length) response[responseSubagents] = new Map(subagents);
  if (causes.length) response[responseCauses] = new Map(causes);
  if (ratings.length) response[responseRatings] = new Map(ratings);
  if (forwards.length) response[responseForwards] = new Map(forwards);
  if (inputs.length) response[responseInputs] = new Map(inputs);
  if (contextMeta) response[responseContextMeta] = contextMeta;
  if (signatures) response[responseSignatures] = signatures;
  if (usage) response[responseUsageRecord] = usage;
  if (cacheReset) response[responseCacheReset] = cacheReset;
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

/** What the subagents of a reply written in parts did, before and after each pause. */
export function composeResponseSubagents(
  previous: Response,
  current: Response,
  result: Response,
): void {
  const before = previous[responseSubagents];
  const after = current[responseSubagents];
  if (before && after) result[responseSubagents] = joinSubagentBuffers(before, after);
  else if (before || after) result[responseSubagents] = before ?? after;
}

/** How the calls of a reply written in parts ended, before and after each pause. */
export function composeResponseCalls(
  previous: Response,
  current: Response,
  result: Response,
): void {
  const causes = new Map([...(previous[responseCauses] ?? []), ...(current[responseCauses] ?? [])]);
  if (causes.size) result[responseCauses] = causes;
  const ratings = new Map([
    ...(previous[responseRatings] ?? []),
    ...(current[responseRatings] ?? []),
  ]);
  if (ratings.size) result[responseRatings] = ratings;
  const forwards = new Map([
    ...(previous[responseForwards] ?? []),
    ...(current[responseForwards] ?? []),
  ]);
  if (forwards.size) result[responseForwards] = forwards;
  /** Only the part after a pause knows its answer, and it starts from the ones before. */
  const inputs = current[responseInputs] ?? previous[responseInputs];
  if (inputs?.size) result[responseInputs] = inputs;
  const before = previous[responseSignatures];
  const after = current[responseSignatures];
  if (before || after)
    result[responseSignatures] = {
      ...((before?.turns || after?.turns) && {
        turns: [...(before?.turns ?? []), ...(after?.turns ?? [])],
      }),
      ...((before?.calls || after?.calls) && { calls: { ...before?.calls, ...after?.calls } }),
    };
}

/** A price is kept only if every part has one: a chat would take the sum of some for the whole. */
function joinUsage(
  before: TResponseUsage | undefined,
  { cost, ...after }: TResponseUsage,
): TResponseUsage {
  if (!before) return after;
  return {
    input: before.input + after.input,
    output: before.output + after.output,
    cacheWrite: before.cacheWrite + after.cacheWrite,
    cacheRead: before.cacheRead + after.cacheRead,
    ...(before.cost != null && cost != null && { cost: before.cost + cost }),
  };
}

/** The cost of a reply written in parts, and the context as its last model call left it. */
export function composeResponseUsage(
  previous: Response,
  current: Response,
  result: Response,
): void {
  const before = previous[responseUsageRecord];
  const after = current[responseUsageRecord];
  if (!after) {
    if (before) result[responseUsageRecord] = before;
    return;
  }
  const summaryUsedTokens = after.summaryUsedTokens ?? before?.summaryUsedTokens;
  result[responseUsageRecord] = {
    ...(after.contextUsage && { contextUsage: after.contextUsage }),
    ...(summaryUsedTokens != null && { summaryUsedTokens }),
    ...(after.usage && { usage: joinUsage(before?.usage, after.usage) }),
  };
}
