import type { AgentGraphNode } from '@librechat/data-schemas';
import type { ParsedServerConfig } from '~/mcp/types';
import { splitByKey } from './units';

const node = (id: string, ...secret_tools: string[]): [string, AgentGraphNode] => [
  id,
  { id, provider: 'test', model: 'test', secret_tools },
];
const unit = {
  server: 'files',
  serverConfig: { type: 'sse', url: 'https://files.example.test' } as ParsedServerConfig,
  required: ['read', 'write'],
  owners: new Set(['a', 'b', 'c']),
  tools: new Map([
    ['read', new Set(['a', 'b'])],
    ['write', new Set(['c'])],
  ]),
};

it('keeps a server whole where no agent has a key of its own for it', () => {
  const agents = new Map([node('a'), node('b', 'mcp_other'), node('c')]);
  expect(splitByKey(unit, agents)).toEqual([unit]);
});

it('checks a server once for each key, with the tools of its agents', () => {
  const agents = new Map([node('a'), node('b', 'mcp_files'), node('c', 'mcp_files')]);
  const units = splitByKey(unit, agents);
  expect(
    units.map(({ owners, required, serverConfig }) => [
      [...owners],
      required,
      serverConfig?.agentKey?.agentId,
    ]),
  ).toEqual([
    [['a'], ['read'], undefined],
    [['b'], ['read'], 'b'],
    [['c'], ['write'], 'c'],
  ]);
  expect(units.map(({ tools }) => [...(tools.get('read') ?? [])])).toEqual([['a'], ['b'], []]);
});
