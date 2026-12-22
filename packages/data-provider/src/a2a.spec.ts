import { hideA2AStepHost, isFailurePart } from './a2a';
import { ContentTypes } from './types/runs';
import { ErrorTypes } from './config';

describe('hideA2AStepHost', () => {
  const step = { tool: 'look', host: 'agents.example.com', input: 'x', cut: ['input'] };

  it.each([
    ['text', JSON.stringify(step)],
    ['an object', step],
  ])('leaves out only the host of arguments stored as %s', (_kind, args) => {
    expect(JSON.parse(hideA2AStepHost(args))).toEqual({ tool: 'look', input: 'x', cut: ['input'] });
  });

  it('keeps nothing of arguments that it cannot read', () => {
    expect(hideA2AStepHost('{"tool":"look","host":"agents.exam')).toBe('{}');
    expect(hideA2AStepHost(undefined)).toBe('{}');
  });
});

describe('isFailurePart', () => {
  const error = (value: unknown) => ({ type: ContentTypes.ERROR, error: value });

  it('counts every error but the note below a complete answer', () => {
    expect(isFailurePart(error(JSON.stringify({ type: ErrorTypes.A2A_ANSWER_REVISED })))).toBe(
      false,
    );
    expect(isFailurePart(error(JSON.stringify({ type: ErrorTypes.A2A_TASK_FAILED })))).toBe(true);
    expect(isFailurePart(error('no JSON'))).toBe(true);
    expect(isFailurePart(error('null'))).toBe(true);
    expect(isFailurePart(error(undefined))).toBe(true);
  });

  it('counts no other part', () => {
    expect(isFailurePart({ type: ContentTypes.TEXT })).toBe(false);
    expect(isFailurePart(null)).toBe(false);
    expect(isFailurePart(undefined)).toBe(false);
  });
});
