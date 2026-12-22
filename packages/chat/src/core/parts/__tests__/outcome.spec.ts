import { Tools, ContentTypes, ToolCallTypes } from 'librechat-data-provider';
import type { TMessageContentParts } from 'librechat-data-provider';
import { getToolMeta, getOutcomeStatus, summarizeSpan } from '../outcome';

const bashPart = (
  id: string,
  output: string,
  name: string = Tools.bash_tool,
  executor: string | null = 'attached_workspace',
) =>
  ({
    type: ContentTypes.TOOL_CALL,
    [ContentTypes.TOOL_CALL]: {
      id,
      name,
      args: { command: 'make test' },
      output,
      progress: 1,
      runStepStatus: 'completed',
      ...(executor != null && { executor }),
    },
  }) as unknown as TMessageContentParts;

describe('getOutcomeStatus', () => {
  it('does not count a client handoff as executed agent activity', () => {
    const part: TMessageContentParts = {
      type: ContentTypes.TOOL_CALL,
      tool_call: {
        type: 'tool_call',
        id: 'client',
        name: 'web_search',
        args: '{}',
        clientToolCall: true,
      },
    };
    expect(getToolMeta(part)).toBeNull();
    expect(
      getToolMeta({ ...part, tool_call: { ...part.tool_call, runStepStatus: 'cancelled' } }),
    ).toMatchObject({ cancelled: true });
  });
  it('keeps identity glyphs for a span that contains both successful and failed calls', () => {
    expect(getOutcomeStatus({ failed: 1, cancelled: 0, total: 3 })).toBeUndefined();
  });

  it('reports failure when every call in the span failed', () => {
    expect(getOutcomeStatus({ failed: 2, cancelled: 0, total: 2 })).toBe('failed');
  });

  it('still reports a stop in a span with a mixed outcome', () => {
    expect(getOutcomeStatus({ failed: 1, cancelled: 1, total: 3 })).toBe('cancelled');
  });
});

describe('summarizeSpan command exit status', () => {
  it('counts a bash call that exited non-zero as failed, like its card', () => {
    const summary = summarizeSpan([
      bashPart('a', 'stdout:\nok\n\n[exit code: 0]'),
      bashPart('b', 'stdout:\n1 failing\n\n[exit code: 1]'),
      bashPart('c', 'stdout:\nslow\n\n[timed out]'),
    ]);
    expect(summary.failed).toBe(2);
  });

  it('ignores a trailer on sandbox output the server did not mark', () => {
    const sandbox = summarizeSpan([
      bashPart('a', 'stdout:\n[exit code: 1]', Tools.bash_tool, null),
    ]);
    expect(sandbox.failed).toBe(0);
    const attached = summarizeSpan([bashPart('a', 'stdout:\n[exit code: 1]')]);
    expect(attached.failed).toBe(1);
  });

  it('does not read exit trailers on tools other than bash', () => {
    const summary = summarizeSpan([bashPart('a', 'stdout:\nx\n\n[exit code: 1]', 'fetch_image')]);
    expect(summary.failed).toBe(0);
  });
});

describe('the step of a remote agent', () => {
  const step = (args: string): TMessageContentParts => ({
    type: ContentTypes.TOOL_CALL,
    tool_call: { type: ToolCallTypes.TOOL_CALL, id: 'a1', name: 'a2a_step', args, output: 'ok' },
  });

  it('is labeled with the name that the remote agent gave, also from a cut preview', () => {
    const args = '{"tool":"get_weather","host":"agents.example.com","input":"';
    expect(getToolMeta(step(args))).toMatchObject({ name: 'a2a_step', label: 'get_weather' });
  });

  it('has no label of its own without one', () => {
    expect(getToolMeta(step('{"tool":"","input":""}'))).not.toHaveProperty('label');
  });

  it.each([
    ['completed', undefined, true],
    ['completed', '', undefined],
    ['cancelled', undefined, undefined],
    [undefined, undefined, undefined],
  ] as const)('that is %s with the output %j is unreported: %s', (status, output, unreported) => {
    const meta = getToolMeta({
      type: ContentTypes.TOOL_CALL,
      tool_call: {
        type: ToolCallTypes.TOOL_CALL,
        id: 'a1',
        name: 'a2a_step',
        args: '{"tool":"look"}',
        output,
        runStepStatus: status,
      },
    });
    expect(meta?.unreported).toBe(unreported);
  });
});
