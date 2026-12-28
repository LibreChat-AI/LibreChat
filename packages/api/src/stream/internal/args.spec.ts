import { CallArgs, withWrittenArgs } from './args';

const step = (id: string, calls: object[]) => ({
  event: 'on_run_step',
  data: { id, stepDetails: { type: 'tool_calls', tool_calls: calls } },
});
const delta = (id: string, calls: object[], extra: object = {}) => ({
  event: 'on_run_step_delta',
  data: { id, delta: { type: 'tool_calls', tool_calls: calls, ...extra } },
});
const follow = (...events: Parameters<CallArgs['observe']>[0][]) => {
  const args = new CallArgs();
  events.forEach((event) => args.observe(event));
  return Object.fromEntries(args.written);
};

describe('CallArgs', () => {
  test('a call whose name comes after its first chunk keeps that chunk', () => {
    expect(
      follow(
        step('s', []),
        delta('s', [{ index: 0, args: '{"a"' }]),
        delta('s', [{ index: 0, id: 'x', name: 'tool', args: ':1' }]),
        delta('s', [{ index: 0, args: '}' }]),
      ),
    ).toEqual({ x: '{"a":1}' });
  });

  test('calls of one step are told apart by their index', () => {
    expect(
      follow(
        step('s', [{ id: 'x', name: 'tool', args: {} }]),
        delta('s', [{ index: 0, id: 'x', name: 'tool', args: '1' }]),
        delta('s', [{ index: 1, id: 'y', name: 'tool', args: '2' }]),
        delta('s', [
          { index: 0, args: '1' },
          { index: 1, args: '2' },
        ]),
      ),
    ).toEqual({ x: '11', y: '22' });
  });

  test('a sign-in or approval prompt is not part of the arguments', () => {
    const open = step('s', [{ id: 'x', name: 'tool', args: '' }]);
    const calls = [{ id: 'x', name: 'tool', args: 'prompt' }];
    expect(
      follow(
        open,
        delta('s', calls, { auth: 'https://example.test' }),
        delta('s', calls, { approval: { actionId: '1', allowed_decisions: [] } }),
      ),
    ).toEqual({});
  });

  test('a finished call is let go, the others of its step are kept', () => {
    expect(
      follow(
        step('s', [
          { id: 'x', name: 'tool', args: '1' },
          { id: 'y', name: 'tool', args: '2' },
        ]),
        { event: 'on_run_step_completed', data: { result: { id: 's', tool_call: { id: 'x' } } } },
      ),
    ).toEqual({ y: '2' });
  });
});

describe('withWrittenArgs', () => {
  const written = new Map([['x', '{"a":']]);
  const part = (call: object) => ({ type: 'tool_call', tool_call: { id: 'x', ...call } });

  test.each([undefined, '', '{', {}])('fills in arguments that are %p', (args) => {
    const content = [part({ args })];
    expect(withWrittenArgs(content, written)).toEqual([part({ args: '{"a":' })]);
    expect(content).toEqual([part({ args })]);
  });

  test.each([
    { args: { a: 1 } },
    { args: '{"a":2}' },
    { args: '', progress: 1 },
    { args: '', output: 'done' },
    { id: 'other', args: '' },
  ])('leaves %p alone', (call) => {
    expect(withWrittenArgs([part(call)], written)).toEqual([part(call)]);
  });
});
