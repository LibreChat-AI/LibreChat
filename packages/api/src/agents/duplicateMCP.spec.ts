import { Constants } from 'librechat-data-provider';
import type { AgentMCPGrant } from '@librechat/data-schemas';
import type { AgentToolFilterDeps } from './attachable';
import { prepareDuplicateMCP } from './duplicateMCP';

const tool = (name: string): string => `search${Constants.mcp_delimiter}${name}`;
const grant = (name: string): AgentMCPGrant => ({
  name,
  source: 'user',
  dbId: '507f1f77bcf86cd799439011',
});

describe('prepareDuplicateMCP', () => {
  it('records authorized identities and drops unapproved source grants', async () => {
    const deps: AgentToolFilterDeps = {
      getCachedTools: jest.fn().mockResolvedValue({ web_search: true }),
      resolveConfigServers: jest.fn().mockResolvedValue({}),
      filterAuthorizedTools: jest.fn(
        async ({ tools, resolvedServerNames, resolvedServerGrants }) => {
          resolvedServerNames.add('shared');
          resolvedServerGrants?.set('shared', grant('shared'));
          return tools.filter((value) => value !== tool('private'));
        },
      ),
    };
    const result = await prepareDuplicateMCP(
      {
        tools: [tool('shared'), tool('private')],
        mcpServerNames: ['stale'],
        mcpServerGrants: [grant('stale')],
      },
      { mcpServerNames: ['shared', 'private'], mcpServerGrants: [grant('private')] },
      deps,
    );
    expect(result).toEqual({
      tools: [tool('shared')],
      mcpServerNames: ['shared'],
      mcpServerGrants: [grant('shared')],
    });
    expect(deps.getCachedTools).toHaveBeenCalledTimes(1);
    expect(deps.resolveConfigServers).toHaveBeenCalledTimes(1);
  });

  it('retains only matching prior identities for tools allowed during registry recovery', async () => {
    const deps: AgentToolFilterDeps = {
      getCachedTools: jest.fn().mockResolvedValue({}),
      resolveConfigServers: jest.fn().mockResolvedValue({}),
      filterAuthorizedTools: jest.fn(async ({ tools, existingTools }) => {
        expect(existingTools).toEqual(tools);
        return [tool('retained')];
      }),
    };
    expect(
      await prepareDuplicateMCP(
        {
          tools: [tool('retained'), tool('discarded')],
          mcpServerNames: ['stale'],
          mcpServerGrants: [grant('stale')],
        },
        {
          mcpServerNames: ['retained', 'discarded'],
          mcpServerGrants: [grant('retained'), grant('discarded')],
        },
        deps,
      ),
    ).toEqual({
      tools: [tool('retained')],
      mcpServerNames: ['retained'],
      mcpServerGrants: [grant('retained')],
    });
  });
});
