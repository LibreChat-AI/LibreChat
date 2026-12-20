import type { InitializedAgent } from '~/agents/initialize';
import type { MCPManager } from '~/mcp/MCPManager';
import type { ServerRequest } from '~/types';
import type { MCPLoadRequest } from './mcp';
import {
  getMCPLoad,
  endMCPLoad,
  PreflightError,
  noteMCPLoadFailure,
} from '~/agents/authority/readiness';
import { createRemoteSubagentHooks } from './subagents';
import { getMCPRequestContext } from '~/mcp/request';
import { resolveMCPStrict } from './mcp';

const missing = { server: 'warehouse', agentId: 'child', status: 'mcp_reauth_required' };

/** Selects a child whose own tool load, once the run started, went without the warehouse server. */
async function select(apiKeyMCPStrict: boolean, onMCPLoad?: jest.Mock) {
  const req = { user: { id: 'owner' }, apiKeyId: 'key-1', apiKeyMCPStrict } as MCPLoadRequest &
    ServerRequest;
  await resolveMCPStrict(req, null, { getAgentApiKeyById: async () => null });
  const context = getMCPRequestContext(req, undefined, { cleanupOnResponse: false });
  noteMCPLoadFailure(context, missing.server, { reason: 'oauth_required' });
  endMCPLoad(context, missing.agentId, [{ server: missing.server, listed: false }]);

  const applyContextToAgent = jest.fn(async () => undefined);
  const hooks = createRemoteSubagentHooks(
    {
      req,
      skillAccess: {
        accessibleSkillIds: [],
        editableSkillIds: [],
        skillsCapabilityEnabled: false,
        ephemeralSkillsToggle: false,
        skillStates: {},
        defaultActiveOnShare: false,
        listSkillsByAccess: jest.fn(),
        listAlwaysApplySkills: jest.fn(),
      },
      getRunContext: () => ({
        userId: 'owner',
        memoryAvailable: false,
        getUserMemories: jest.fn(),
        getFormattedMemories: jest.fn(),
        mcpManager: {} as MCPManager,
      }),
      onMCPLoad,
    },
    {
      buildAgentScopedContext: async () => new Map(),
      buildInlineMemoryContext: async () => '',
      applyContextToAgent,
    },
  );
  const selected = hooks.prepareSelectedAgent({ id: 'child' } as InitializedAgent);
  return { req, selected, applyContextToAgent };
}

describe('createRemoteSubagentHooks', () => {
  it('refuses a child that went without an MCP server when the run is strict', async () => {
    const { req, selected, applyContextToAgent } = await select(true);
    await expect(selected).rejects.toBeInstanceOf(PreflightError);
    expect(applyContextToAgent).not.toHaveBeenCalled();
    expect(getMCPLoad(req)).toEqual([missing]);
  });

  it('runs the child of any other run, and tells the run which server it went without', async () => {
    const onMCPLoad = jest.fn();
    const { req, selected, applyContextToAgent } = await select(false, onMCPLoad);
    await selected;
    const skipped = [{ ...missing, skipped: true }];
    expect(applyContextToAgent).toHaveBeenCalledTimes(1);
    expect(onMCPLoad).toHaveBeenCalledWith(skipped);
    expect(getMCPLoad(req)).toEqual(skipped);
  });
});
