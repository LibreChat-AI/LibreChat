import { formatUIAction, OVERSIZED_UI_ACTION } from '../actions';

describe('formatUIAction', () => {
  it('accepts arrays of JSON values without charging their index keys', () => {
    const params = { values: Array<number>(4000).fill(0) };
    const text = `Requested tool: plot\n\n${JSON.stringify(params)}`;
    const request = { type: 'tool' as const, payload: { toolName: 'plot', params } };
    expect(formatUIAction(request, text.length)).toBe(text);
    expect(formatUIAction(request, text.length - 1)).toBe(OVERSIZED_UI_ACTION);
  });

  it('checks JSON escaping without charging for omitted object fields', () => {
    const params = { text: '\n"', ['unused'.repeat(256)]: undefined };
    const text = `Requested intent: preview\n\n${JSON.stringify(params)}`;
    const request = { type: 'intent' as const, payload: { intent: 'preview', params } };
    expect(formatUIAction(request, text.length)).toBe(text);
    expect(formatUIAction(request, text.length - 1)).toBe(OVERSIZED_UI_ACTION);
  });
});
