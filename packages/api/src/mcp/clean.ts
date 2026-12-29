import type { InputRequiredResult } from '@modelcontextprotocol/client';
import type { Redactor } from '~/agents/credentials/redact';
import type { MCPResult } from './requests';
import { getStrictRedactor } from '~/agents/credentials/redact';

type MCPTool = MCPResult<'tools/list'>['tools'][number];

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v != null && typeof v === 'object' && !Array.isArray(v);

const setOwn = (target: Record<string, unknown>, key: string, value: unknown): void => {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
};

function cleanToolMeta(meta: unknown, redact: Redactor, strictRedact: Redactor): unknown {
  if (!isRecord(meta)) return redact(meta);
  const ui = isRecord(meta.ui) ? meta.ui : undefined;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(meta)) {
    if (key === 'ui/resourceUri') {
      setOwn(out, key, value);
    } else if (key === 'ui' && ui) {
      const uiOut: Record<string, unknown> = {};
      for (const [uiKey, uiValue] of Object.entries(ui)) {
        if (uiKey === 'resourceUri' || uiKey === 'visibility') {
          setOwn(uiOut, uiKey, uiValue);
        } else {
          setOwn(uiOut, String(strictRedact(uiKey)), redact(uiValue));
        }
      }
      setOwn(out, key, uiOut);
    } else {
      setOwn(out, String(strictRedact(key)), redact(value));
    }
  }
  return out;
}

/** Cleans display texts (descriptions, titles, annotations, metadata) on MCP tools while keeping names and schemas intact. */
export function cleanMCPToolTexts(tools: readonly MCPTool[], redact: Redactor): MCPTool[] {
  const strictRedact = getStrictRedactor(redact);
  return tools.map((tool) => {
    const { name, inputSchema, outputSchema, _meta, ...rest } = tool;
    return {
      ...(redact(rest) as Omit<MCPTool, 'name' | 'inputSchema' | 'outputSchema' | '_meta'>),
      ...(_meta !== undefined && {
        _meta: cleanToolMeta(_meta, redact, strictRedact) as MCPTool['_meta'],
      }),
      name,
      inputSchema,
      ...(outputSchema !== undefined && { outputSchema }),
    };
  });
}

/**
 * Checks whether cleaning an `input_required` response would change values that must round-trip
 * verbatim. `requestState` uses the full redactor; newly refused question and link identifiers use
 * the stricter redactor so ordinary words and dates keep existing behavior.
 */
export function findBrokenQuestionReason(
  answer: InputRequiredResult,
  redact: Redactor,
): string | null {
  if (
    typeof answer.requestState === 'string' &&
    redact(answer.requestState) !== answer.requestState
  ) {
    return 'a secret to be stored';
  }
  const strictRedact = getStrictRedactor(redact);
  for (const [key, request] of Object.entries(answer.inputRequests ?? {})) {
    if (strictRedact(key) !== key) return 'a secret in a question';
    if (strictRedact(request.method) !== request.method) return 'a secret in a question';
    const rawParams: unknown = request.params;
    if (!isRecord(rawParams)) continue;
    if (typeof rawParams.mode === 'string' && strictRedact(rawParams.mode) !== rawParams.mode) {
      return 'a secret in a question';
    }
    if (rawParams.mode === 'url') {
      if (
        (typeof rawParams.url === 'string' && strictRedact(rawParams.url) !== rawParams.url) ||
        (typeof rawParams.elicitationId === 'string' &&
          strictRedact(rawParams.elicitationId) !== rawParams.elicitationId)
      ) {
        return 'a secret in a question';
      }
    }
  }
  return null;
}
