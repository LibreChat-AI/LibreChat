/** What the record holds is tested in packages/api (`meter.spec.ts`); here, what the chat hands it. */
const mockBuildUsageRecord = jest.fn();
jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  buildUsageRecord: (...args) => mockBuildUsageRecord(...args),
}));

const { keepMCPLoad } = require('@librechat/api');
const AgentClient = require('../client');

const build = (self) =>
  AgentClient.prototype.buildResponseMetadata.call({
    getEncoding: () => 'o200k_base',
    options: {
      req: { config: { endpoints: { agents: { maxRetainedToolCountChars: 1_048_576 } } } },
    },
    ...self,
  });

describe('AgentClient.buildResponseMetadata', () => {
  it('stores the context and the cost of the turn, from what its handlers noted', () => {
    const usage = { input: 10, output: 5, cacheWrite: 0, cacheRead: 0 };
    mockBuildUsageRecord.mockReturnValue({ usage });
    const sink = { latest: null, count: 0 };
    const events = [{ input_tokens: 10, output_tokens: 5 }];
    const contentParts = [{ type: 'text', text: 'Hi' }];
    const metadata = build({
      contentParts,
      usageEmitSink: events,
      contextUsageSink: sink,
      stepLimitReached: true,
      collectedThoughtSignatures: { calls: { a: 'signature' } },
    });
    expect(metadata).toEqual({ usage, thoughtSignatures: { calls: { a: 'signature' } } });
    expect(mockBuildUsageRecord).toHaveBeenCalledWith({
      sink,
      events,
      contentParts,
      encoding: 'o200k_base',
      maxCountChars: 1_048_576,
      stoppedAtToolLimit: true,
    });
  });

  it('stores nothing for a turn that reported nothing', () => {
    mockBuildUsageRecord.mockReturnValue({});
    expect(build({})).toBeUndefined();
  });

  it('names the servers the turn went without because their sign-in was refused', () => {
    mockBuildUsageRecord.mockReturnValue({});
    const req = {};
    const outcome = { status: 'mcp_reauth_required', skipped: true };
    keepMCPLoad(req, [
      { ...outcome, server: 'sales', signInRefused: true },
      { ...outcome, server: 'mail' },
    ]);
    expect(build({ options: { req } })).toEqual({ mcpRefused: ['sales'] });
  });

  it('includes the OpenAI PDF image page-limit note only on a finished answer, not while paused or aborted', () => {
    mockBuildUsageRecord.mockReturnValue({});
    const pdfImageLimit = [{ file_id: 'f1', filename: 'scan.pdf' }];
    expect(build({ pdfImageLimitMetadata: { pdfImageLimit } })).toEqual({ pdfImageLimit });
    expect(
      build({
        pendingApproval: { actionId: 'a1' },
        pdfImageLimitMetadata: { pdfImageLimit },
      }),
    ).toBeUndefined();
    expect(
      build({
        abortController: { signal: { aborted: true } },
        pdfImageLimitMetadata: { pdfImageLimit },
      }),
    ).toBeUndefined();
  });
});
