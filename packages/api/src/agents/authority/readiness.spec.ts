import {
  mcpFailure,
  denyMCPLoad,
  endMCPLoad,
  readMCPLoad,
  noteMCPReinit,
  createMCPLoad,
  mcpRefusalStatus,
  noteMCPLoadFailure,
} from './readiness';
import { BackgroundSignInRequiredError } from '~/auth/background/errors';
import { OAuthPromptUnattendedError } from '~/mcp/oauth/unattended';
import { OboTokenResolutionError } from '~/mcp/oauth/obo';
import { MCPOAuthDeferredError } from '~/mcp/errors';

describe('mcpFailure', () => {
  it.each([
    ['oauth_required', 'mcp_reauth_required'],
    ['credentials_rejected', 'mcp_reauth_required'],
    ['missing_custom_user_vars', 'mcp_configuration_missing'],
    ['not_configured', 'mcp_configuration_missing'],
    ['not_permitted', 'mcp_permission_denied'],
    ['unreachable', 'mcp_unavailable'],
    ['initialization_failed', 'mcp_unavailable'],
  ] as const)('judges a load that names %s as %s', (reason, status) => {
    expect(mcpFailure({ reason })).toEqual({ status });
  });

  it('judges an unattended sign-in prompt as needing sign-in', () => {
    expect(mcpFailure({ error: new OAuthPromptUnattendedError() })).toEqual({
      status: 'mcp_reauth_required',
    });
  });

  it('judges a connection that stopped for the user to authorize as needing sign-in', () => {
    const error = new MCPOAuthDeferredError('OAuth flow initiated - return early');
    expect(mcpFailure({ error })).toEqual({ status: 'mcp_reauth_required' });

    /** The reconnect notes it before its result says so, and the first cause stands. */
    const context = {};
    noteMCPLoadFailure(context, 'Notes', { error });
    noteMCPReinit(context, 'Notes', { availableTools: null, failureReason: 'oauth_required' });
    endMCPLoad(context, 'agent', [{ server: 'Notes', listed: false }], ['Notes']);
    expect(readMCPLoad(context)).toEqual([
      { server: 'Notes', agentId: 'agent', status: 'mcp_reauth_required' },
    ]);
  });

  it('judges a missing upstream provider as configuration, with the unattended diagnosis', () => {
    const error = new OboTokenResolutionError('missing_upstream_provider', 'no provider', false);
    expect(mcpFailure({ error })).toEqual({
      status: 'mcp_configuration_missing',
      detail: 'unattended_auth_required',
    });
  });

  it('says of a missing background sign-in that it is one', () => {
    expect(mcpFailure({ error: new BackgroundSignInRequiredError('missing') })).toEqual({
      status: 'mcp_reauth_required',
      signedOut: true,
    });
  });

  it('judges any other error as unavailable', () => {
    expect(mcpFailure({ error: new Error('connection refused') })).toEqual({
      status: 'mcp_unavailable',
    });
  });

  it('answers 503 only for an unavailable server', () => {
    expect(mcpRefusalStatus('mcp_unavailable')).toBe(503);
    expect(mcpRefusalStatus('mcp_reauth_required')).toBe(400);
    expect(mcpRefusalStatus('mcp_configuration_missing')).toBe(400);
    expect(mcpRefusalStatus('mcp_permission_denied')).toBe(400);
  });
});

describe('a request tool load', () => {
  it('records each server an agent went without, by the first cause noted for it', () => {
    const context = {};
    noteMCPLoadFailure(context, 'warehouse', { error: new OAuthPromptUnattendedError() });
    // The result that reports the same server afterwards says less, and does not replace it.
    noteMCPReinit(context, 'warehouse', { failureReason: 'unreachable' });
    noteMCPReinit(context, 'docs', { failureReason: 'missing_custom_user_vars' });
    noteMCPReinit(context, 'ready', { availableTools: {} });
    endMCPLoad(context, 'agent_a', [
      { server: 'warehouse', listed: false },
      { server: 'docs', listed: false },
      { server: 'search', listed: true },
      { server: 'gone', listed: false },
    ]);
    expect(readMCPLoad(context)).toEqual([
      { server: 'warehouse', agentId: 'agent_a', status: 'mcp_reauth_required' },
      { server: 'docs', agentId: 'agent_a', status: 'mcp_configuration_missing' },
      { server: 'search', agentId: 'agent_a', status: 'mcp_configuration_missing' },
      { server: 'gone', agentId: 'agent_a', status: 'mcp_unavailable' },
    ]);
  });

  it('records a server put off for a missing request value as configuration, not as down', () => {
    const context = {};
    const load = createMCPLoad(context);
    load.reinit('templated', { availableTools: null, connectionDeferred: true });
    load.reinit('down', { availableTools: null });
    load.end('agent_a', [
      { server: 'templated', listed: false },
      { server: 'down', listed: false },
    ]);
    expect(readMCPLoad(context)).toEqual([
      { server: 'templated', agentId: 'agent_a', status: 'mcp_configuration_missing' },
      { server: 'down', agentId: 'agent_a', status: 'mcp_unavailable' },
    ]);
  });

  it('records a server still waiting for its user to sign in as needing sign-in', () => {
    const context = {};
    endMCPLoad(context, 'agent_a', [{ server: 'warehouse', listed: false }], ['warehouse']);
    expect(readMCPLoad(context)).toEqual([
      { server: 'warehouse', agentId: 'agent_a', status: 'mcp_reauth_required' },
    ]);
  });

  it("records each server one agent's load reports, and the ones it set aside, once", () => {
    const context = {};
    const load = createMCPLoad(context);
    load.failed('registry', new Error('down'));
    load.unconfigured('gone');
    load.incomplete('docs');
    load.setAside('shadowed');
    load.reinit('flaky', { failureReason: 'unreachable' });
    load.end(
      'agent_a',
      ['registry', 'gone', 'docs', 'flaky'].map((server) => ({ server, listed: false })),
    );
    expect(readMCPLoad(context)).toEqual([
      { server: 'registry', agentId: 'agent_a', status: 'mcp_unavailable' },
      { server: 'gone', agentId: 'agent_a', status: 'mcp_configuration_missing' },
      { server: 'docs', agentId: 'agent_a', status: 'mcp_configuration_missing' },
      { server: 'flaky', agentId: 'agent_a', status: 'mcp_unavailable' },
      { server: 'shadowed', agentId: 'agent_a', status: 'mcp_configuration_missing' },
    ]);
    // Another agent's load starts with nothing set aside.
    createMCPLoad(context).end('agent_b', []);
    expect(readMCPLoad(context)).toHaveLength(5);
  });

  it('keeps each agent of the request apart', () => {
    const context = {};
    endMCPLoad(context, 'agent_a', [{ server: 'docs', listed: false }]);
    endMCPLoad(context, 'agent_b', [{ server: 'docs', listed: false }]);
    expect(readMCPLoad(context).map(({ agentId }) => agentId)).toEqual(['agent_a', 'agent_b']);
  });

  it('records every MCP server of an agent whose user may not use MCP as denied, and none of its other tools', () => {
    const context = {};
    denyMCPLoad(
      context,
      'agent_a',
      ['query_mcp_warehouse', 'search_mcp_docs', 'calculator'],
      false,
    );
    expect(readMCPLoad(context)).toEqual([
      { server: 'warehouse', agentId: 'agent_a', status: 'mcp_permission_denied' },
      { server: 'docs', agentId: 'agent_a', status: 'mcp_permission_denied' },
    ]);
    const allowed = {};
    denyMCPLoad(allowed, 'agent_a', ['query_mcp_warehouse'], true);
    expect(readMCPLoad(allowed)).toEqual([]);
  });

  it('records nothing for a load that went without no server', () => {
    const context = {};
    noteMCPLoadFailure(context, 'warehouse', { reason: 'unreachable' });
    endMCPLoad(context, 'agent_a', []);
    expect(readMCPLoad(context)).toEqual([]);
    expect(readMCPLoad(undefined)).toEqual([]);
  });
});
