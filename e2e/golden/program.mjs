/**
 * An MCP server that is a program. It notes in `PROGRAM_LOG` who started it and what it was given,
 * and has one tool, which answers with the value it got, and not at all to `wait`.
 */
import fs from 'node:fs';
import { createInterface } from 'node:readline';

const { PROGRAM_LOG = '', PROGRAM_NAME, GIVEN } = process.env;
const note = { name: PROGRAM_NAME, pid: process.pid, parent: process.ppid, given: GIVEN };
fs.appendFileSync(PROGRAM_LOG, `${JSON.stringify(note)}\n`);

const schema = { type: 'object', properties: { value: { type: 'string' } } };
const answers = {
  initialize: ({ protocolVersion }) => ({
    protocolVersion,
    capabilities: { tools: {} },
    serverInfo: { name: 'golden-program', version: '1.0.0' },
  }),
  ping: () => ({}),
  'tools/list': () => ({
    tools: [{ name: 'echo', description: 'Repeats a value', inputSchema: schema }],
  }),
  'tools/call': ({ arguments: { value } }) => ({
    content: [{ type: 'text', text: `echo: ${value}` }],
  }),
};

createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id == null || params?.arguments?.value === 'wait') return;
  const result = answers[method]?.(params);
  const reply = result ? { result } : { error: { code: -32601, message: 'Unknown method' } };
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, ...reply })}\n`);
});
