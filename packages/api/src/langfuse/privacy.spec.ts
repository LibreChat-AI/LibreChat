import { z } from 'zod';
import { tool } from '@langchain/core/tools';
import { Providers, Run } from '@librechat/agents';
import { HumanMessage } from '@librechat/agents/langchain/messages';
import type { AppConfig } from '@librechat/data-schemas';
import { isLangfusePrivacyMaskingSupported } from './policy';
import { buildLangfuseConfig } from './config';

type ExportedSpan = {
  name: string;
  status: unknown;
  attributes: Record<string, unknown>;
  events: { name: string; attributes?: Record<string, unknown> }[];
};

const mockExported: ExportedSpan[] = [];

/** Only the network transport is replaced: the real span processor, including the runtime's masking, still runs. */
jest.mock('@langfuse/otel', () => {
  const actual = jest.requireActual('@langfuse/otel');
  class CapturingLangfuseSpanProcessor extends actual.LangfuseSpanProcessor {
    constructor(params?: Record<string, unknown>) {
      super({
        ...params,
        exportMode: 'immediate',
        shouldExportSpan: () => true,
        exporter: {
          export: (spans: ExportedSpan[], done: (result: { code: number }) => void) => {
            mockExported.push(...spans);
            done({ code: 0 });
          },
          shutdown: () => Promise.resolve(),
        },
      });
    }
  }
  return { ...actual, LangfuseSpanProcessor: CapturingLangfuseSpanProcessor };
});

/**
 * Exercises the host and runtime contract together: LibreChat's run config
 * builder and the installed `@librechat/agents` runtime, with a real run
 * (tool call included) whose spans are captured at the exporter. A drift on
 * either side, the policy shape LibreChat passes or what the runtime masks,
 * fails here instead of exporting content.
 */
const MARKERS = {
  user: 'privacy-user-5d1c',
  toolArgs: 'privacy-tool-args-5d1c',
  toolOutput: 'privacy-tool-output-5d1c',
  answer: 'privacy-answer-5d1c',
} as const;

const ENV_KEYS = [
  'LANGFUSE_PUBLIC_KEY',
  'LANGFUSE_SECRET_KEY',
  'LANGFUSE_BASE_URL',
  'LANGFUSE_FORCE_FLUSH_ON_DISPOSE',
  'LANGFUSE_FANOUT_ENABLED',
  'TENANT_ISOLATION_STRICT',
] as const;

const echoTool = tool(async ({ text }) => `${MARKERS.toolOutput}:${text}`, {
  name: 'echo',
  description: 'Echoes text for the privacy contract test.',
  schema: z.object({ text: z.string() }),
});

/** Everything a span would put on the wire. */
function serialize(spans: ExportedSpan[]): string {
  return spans
    .map((span) =>
      JSON.stringify({
        name: span.name,
        status: span.status,
        attributes: span.attributes,
        events: span.events.map((event) => ({ name: event.name, attributes: event.attributes })),
      }),
    )
    .join('\n');
}

async function exportRun(langfuse: AppConfig['langfuse'], runId: string): Promise<ExportedSpan[]> {
  mockExported.length = 0;
  const config = buildLangfuseConfig({
    runId,
    appConfig: { langfuse } as AppConfig,
    user: { id: 'user-privacy', email: 'alice@example.com' },
  });
  const run = await Run.create({
    runId,
    graphConfig: {
      type: 'standard',
      agents: [
        {
          agentId: 'privacy-agent',
          name: 'Privacy Agent',
          provider: Providers.OPENAI,
          clientOptions: { modelName: 'gpt-4o-mini', apiKey: 'test-key' },
          instructions: 'Use the echo tool when asked.',
          maxContextTokens: 8000,
          tools: [echoTool],
        },
      ],
    },
    langfuse: config,
    returnContent: true,
    skipCleanup: true,
  });
  run.Graph?.overrideTestModel(
    [`${MARKERS.answer} using the tool.`, `${MARKERS.answer} done.`],
    1,
    [{ id: 'call_echo', name: 'echo', args: { text: MARKERS.toolArgs }, type: 'tool_call' }],
  );
  await run.processStream(
    { messages: [new HumanMessage(MARKERS.user)] },
    { configurable: { thread_id: 'privacy-thread', user_id: 'user-privacy' }, version: 'v2' },
  );
  return [...mockExported];
}

describe('Langfuse privacy across the agents runtime', () => {
  jest.setTimeout(60_000);

  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    process.env.LANGFUSE_PUBLIC_KEY = 'pk-privacy-contract';
    process.env.LANGFUSE_SECRET_KEY = 'sk-privacy-contract';
    process.env.LANGFUSE_BASE_URL = 'https://langfuse.privacy-contract.example';
    process.env.LANGFUSE_FORCE_FLUSH_ON_DISPOSE = 'true';
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = saved[key];
      }
    }
  });

  it('exports the markers in full mode, so the capture can see content', async () => {
    const spans = await exportRun({ privacy: { mode: 'full' } }, 'privacy-full');

    const exported = serialize(spans);
    const missing = Object.entries(MARKERS)
      .filter(([, marker]) => !exported.includes(marker))
      .map(([label]) => label);
    expect(missing).toEqual([]);
  });

  it('exports spans without any marker under metricsOnly', async () => {
    expect(isLangfusePrivacyMaskingSupported()).toBe(true);

    const spans = await exportRun({ privacy: { mode: 'metricsOnly' } }, 'privacy-metrics-only');

    expect(spans.length).toBeGreaterThan(0);
    const exported = serialize(spans);
    const leaked = Object.entries(MARKERS)
      .filter(([, marker]) => exported.includes(marker))
      .map(([label]) => label);
    expect(leaked).toEqual([]);
  });
});
