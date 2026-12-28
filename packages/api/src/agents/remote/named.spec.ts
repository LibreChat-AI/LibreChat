import { readNamedFileIds } from './named';

const responses = (input: unknown) =>
  ({ protocol: 'responses', payload: { model: 'agent-1', input } }) as Parameters<
    typeof readNamedFileIds
  >[0];
const file = (file_id: string) => ({ type: 'input_file', file_id });

describe('readNamedFileIds', () => {
  it('reads documents and images of the messages, each once', () => {
    const image = { type: 'input_image', file_id: 'image' };
    const text = { type: 'input_text', text: 'Hi' };
    const input = [
      { role: 'user', content: [text, file('one'), image] },
      { role: 'user', content: [file('one'), file('two')] },
    ];
    expect(readNamedFileIds(responses(input))).toEqual(['one', 'image', 'two']);
  });

  it('reads the files of Chat Completions messages', () => {
    const content = [
      { type: 'text' as const, text: 'Hi' },
      { type: 'file' as const, file: { file_id: 'one' } },
    ];
    const payload = { model: 'agent-1', messages: [{ role: 'user' as const, content }] };
    expect(readNamedFileIds({ protocol: 'chat.completions', payload })).toEqual(['one']);
  });

  it('finds none in text, in files sent along, by address or by a tool, and in malformed parts', () => {
    expect(readNamedFileIds(responses('Hi'))).toEqual([]);
    const input = [
      { role: 'user', content: 'Hi' },
      {
        role: 'user',
        content: [
          null,
          { type: 'input_file', filename: 'a.csv', file_data: 'data:text/csv;base64,YQ==' },
          { type: 'input_file', file_url: 'https://example.com/a.pdf' },
          { type: 'input_file', file_id: 7 },
          { type: 'file', file: null },
        ],
      },
      { type: 'function_call_output', call_id: 'call', output: [file('from-a-tool')] },
    ];
    expect(readNamedFileIds(responses(input))).toEqual([]);
  });

  it('looks none up for a request that names more than it may', () => {
    const input = [{ role: 'user', content: [file('one'), file('one'), file('two')] }];
    expect(readNamedFileIds(responses(input), 3)).toEqual(['one', 'two']);
    expect(readNamedFileIds(responses(input), 2)).toEqual([]);
  });
});
