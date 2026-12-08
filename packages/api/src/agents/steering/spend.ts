import { z } from 'zod';
import { createHash } from 'node:crypto';
import type { ClientOptions } from 'openai';
import type { createLiveSteerApproval } from './live';

const url = 'https://api.openai.com/v1/chat/completions';
const model = 'gpt-5.4-mini-2026-03-17';
// Provider caps: developers.openai.com/api/docs/models/gpt-5.4-mini.
const maxInput = 272_000;
const maxOutput = 128_000;
// Highest public global text rates (Fast, uncached), in tenths of a microdollar/token.
// developers.openai.com/api/docs/pricing
const inputRate = 15;
const outputRate = 90;

const payload = z.strictObject({
  model: z.literal(model),
  messages: z
    .array(
      z.strictObject({
        role: z.enum(['system', 'developer', 'user', 'assistant']),
        content: z.string(),
      }),
    )
    .min(1),
  service_tier: z.literal('default'),
  // Includes reasoning tokens, unlike a visible-text allowance.
  max_completion_tokens: z.int().min(1).max(maxOutput),
  n: z.literal(1).optional(),
  stream: z.boolean().optional(),
  stream_options: z.strictObject({ include_usage: z.boolean() }).optional(),
  store: z.literal(false).optional(),
});

type Code =
  | 'SPEND_USED'
  | 'SPEND_EXPIRED'
  | 'SPEND_ROUTE'
  | 'SPEND_PAYLOAD'
  | 'SPEND_APPROVAL'
  | 'SPEND_LIMIT'
  | 'SPEND_RESERVATION';

function deny(code: Code): never {
  // Fetch must reject rather than return a synthetic provider response.
  throw Object.assign(new Error(code), { code });
}

type Configuration = { fetch: NonNullable<ClientOptions['fetch']>; maxRetries: 0 };
type Approval = Parameters<typeof createLiveSteerApproval>;
type Consume = Extract<
  Awaited<ReturnType<typeof createLiveSteerApproval>>,
  { ok: true }
>['consume'];
type Attestation = {
  path: 'primary' | 'tool' | 'subagent' | 'fallback' | 'auxiliary';
  publicGlobalPricing: boolean;
};

/** Candidate for one dedicated primary call only; not a run-wide guard or a delivery hook. */
export function createSteerSpendGate(
  actor: Approval[0],
  scope: Approval[1],
  expiresAt: Approval[2],
  deps: {
    /** The dedicated first-party client's fixed credential; no project/org overrides. */
    apiKey: string;
    /** The owner binds this to the existing one-shot approval and exact execution. */
    consume: Consume;
    /** Owner-local, synchronous check on the actual call path and credential's pricing. */
    attest: (scope: Readonly<Approval[1]>) => Attestation | undefined;
    /** Atomically reserve the full approved ceiling; there is deliberately no release. */
    reserve: (microusd: number) => boolean;
    /** Trusted direct transport: no proxy, redirect, retry interceptor or replay. */
    send: (request: Request) => Promise<Response>;
  },
): Configuration {
  const owner = Object.freeze({ ...actor });
  const binding = Object.freeze({ ...scope });
  const { apiKey, consume, attest, reserve, send } = deps;
  let used = false;
  return {
    maxRetries: 0,
    async fetch(input, init) {
      if (used) deny('SPEND_USED');
      used = true;
      if (!Number.isSafeInteger(expiresAt) || Date.now() >= expiresAt) {
        deny('SPEND_EXPIRED');
      }
      if (
        binding.provider !== 'openAI' ||
        binding.model !== model ||
        (typeof input !== 'string' && !(input instanceof URL)) ||
        String(input) !== url ||
        init?.method !== 'POST'
      ) {
        deny('SPEND_ROUTE');
      }
      const headers = new Headers(init.headers);
      if (
        !apiKey ||
        headers.get('authorization') !== `Bearer ${apiKey}` ||
        headers.has('openai-organization') ||
        headers.has('openai-project') ||
        headers.get('x-stainless-retry-count') !== '0'
      ) {
        deny('SPEND_ROUTE');
      }
      if (typeof init.body !== 'string') deny('SPEND_PAYLOAD');
      let json: unknown;
      try {
        json = JSON.parse(init.body);
      } catch {
        deny('SPEND_PAYLOAD');
      }
      const result = payload.safeParse(json);
      if (!result.success) deny('SPEND_PAYLOAD');
      const { messages } = result.data;
      const last = messages[messages.length - 1];
      if (
        last?.role !== 'user' ||
        !last.content ||
        Buffer.from(last.content, 'utf8').toString('utf8') !== last.content ||
        createHash('sha256').update(last.content).digest('hex') !== binding.digest
      ) {
        deny('SPEND_APPROVAL');
      }
      const bound = Math.ceil(
        (maxInput * inputRate + result.data.max_completion_tokens * outputRate) / 10,
      );
      if (!Number.isSafeInteger(binding.maxSpendMicrousd) || bound > binding.maxSpendMicrousd) {
        deny('SPEND_LIMIT');
      }
      const bytes = new TextEncoder().encode(JSON.stringify(result.data));
      // Re-encode only the inspected fields. A stream body prevents fetch's 421 replay.
      const options: RequestInit & { duplex: 'half' } = {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        }),
        duplex: 'half',
        redirect: 'error',
        signal: init.signal,
      };
      const request = new Request(url, options);
      if (request.signal.aborted) deny('SPEND_ROUTE');
      if (!(await consume(owner, binding)).ok) deny('SPEND_APPROVAL');
      const route = attest(binding);
      if (
        route?.path !== 'primary' ||
        route.publicGlobalPricing !== true ||
        request.signal.aborted
      ) {
        deny('SPEND_ROUTE');
      }
      if (Date.now() >= expiresAt) deny('SPEND_EXPIRED');
      if (!reserve(binding.maxSpendMicrousd)) deny('SPEND_RESERVATION');
      return send(request);
    },
  };
}
