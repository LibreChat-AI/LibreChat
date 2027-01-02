import { Keyv } from 'keyv';
import { AgentCapabilities, Permissions, PermissionTypes } from 'librechat-data-provider';
import type {
  ScheduleMCPConsentStorage,
  ScheduleConsentSnapshot,
  IUser,
  IRole,
  AppConfig,
} from '@librechat/data-schemas';
import type { ScheduledMCPIdentity, RunGrantTarget } from 'librechat-data-provider';
import type { ScheduledMCPBearerResult, ScheduledMCPResourceBearerResolver } from './bearer';
import type { MCPOAuthTokens } from '~/mcp/oauth/types';
import type { ParsedServerConfig } from '~/mcp/types';
import {
  createScheduledMCPBearerHost,
  createScheduledMCPBearerHeaderResolver,
  createMCPPermissionDeniedError,
  attachScheduledMCPBearer,
  resolveScheduledMCPBearerConfig,
  prepareScheduledMCPBearer,
  bindScheduledMCPBearerInvocation,
  rejectScheduledMCPBearer,
} from './bearer';
import {
  createMCPRequestContext,
  cleanupMCPRequestContext,
  quiesceMCPRequestContext,
} from '~/mcp/request';
import { createRunGrantExecution, bindRunGrantInvocation } from '~/agents/authority/execution';
import { MockKeyv, createOAuthMCPServer } from '~/mcp/__tests__/helpers/oauthTestServer';
import { getRunGrantConfigurationRevision } from '~/agents/authority/configuration';
import { MCPServersRegistry } from '~/mcp/registry/MCPServersRegistry';
import { restoreExecutionContext } from '~/agents/authority/context';
import { createRunGrantService } from '~/agents/authority/service';
import { MCPConnectionFactory } from '~/mcp/MCPConnectionFactory';
import { pinStorage } from '~/agents/authority/execution.helper';
import { actingPrincipal } from '~/agents/authority/principal';
import { createScheduleMCPPreflight } from './mcp';
import { asTurn } from '~/agents/chat/turn.helper';
import { FlowStateManager } from '~/flow/manager';
import { MCPConnection } from '~/mcp/connection';
import { MCPManager } from '~/mcp/MCPManager';
import { createSafeUser } from '~/utils/env';

const user = { id: 'owner', tenantId: 'tenant', role: 'USER' } as IUser;
/** What a connection or a tool call is handed: the user a run carries, which has no tenant. */
const caller = createSafeUser(user) as IUser;
/** Whom a scope is attached for: the user the request authenticated. */
const principal = actingPrincipal(user)!;
/** Attaches the owner's scope, as the run host and the readiness check do. */
const attach = (
  context: Parameters<typeof attachScheduledMCPBearer>[0],
  host?: Parameters<typeof attachScheduledMCPBearer>[2],
  stage: Parameters<typeof attachScheduledMCPBearer>[3] = 'invoke',
  options: Parameters<typeof attachScheduledMCPBearer>[5] = {},
) => attachScheduledMCPBearer(context, identity, host, stage, undefined, { principal, ...options });
const identity: ScheduledMCPIdentity = {
  scheduleId: 'schedule',
  ownerId: user.id,
  tenantId: 'tenant',
  agentId: 'root',
  invocationMode: 'delegated',
};
const config: ParsedServerConfig = {
  type: 'streamable-http',
  url: 'https://resource.test/mcp',
  source: 'yaml',
  headers: { Authorization: 'Bearer {{LIBRECHAT_OPENID_ACCESS_TOKEN}}' },
};

/**
 * `everything`: the owner allowed the whole agent, and listed no tool. `tools` is what the
 * agents select on the server when the owner confirms.
 */
async function bearerFixture(serverConfig = config, everything = false, tools = ['echo']) {
  let time = Date.now();
  let allowed = true;
  const target: RunGrantTarget = {
    resource: {
      serverName: 'Files',
      url: serverConfig.url!,
      credentialMode: 'resource_bearer',
      issuer: 'https://issuer.test/',
      audience: 'files',
      scopes: ['read'],
      configurationRevision: '',
    },
    permittedTools: [
      { agentId: 'root', tools: [...tools] },
      { agentId: 'child', tools: [...tools] },
    ],
    policyRevision: 'offered-selections',
  };
  target.resource.configurationRevision = getRunGrantConfigurationRevision(
    serverConfig,
    target.resource,
  );
  const snapshot: ScheduleConsentSnapshot = {
    agentId: 'root',
    enabled: true,
    configRevision: 0,
    enrollment: null,
  };
  const storage: ScheduleMCPConsentStorage = {
    readRunGrant: async () => structuredClone(snapshot),
    confirmRunGrant: async (input) => {
      snapshot.enrollment = structuredClone(input.enrollment);
      return true;
    },
    // As the real storage does: the grant itself is marked, and each of its consents.
    revokeRunGrant: async () => {
      if (snapshot.enrollment) snapshot.enrollment.revokedAtMs = time;
      for (const c of snapshot.enrollment?.consents ?? []) c.revokedAtMs = time;
      return true;
    },
    admitRunGrant: async (input) =>
      (input.requireEnabled === false || snapshot.enabled) &&
      snapshot.configRevision === input.expectedConfigRevision &&
      snapshot.enrollment?.revision === input.revision &&
      snapshot.enrollment.consents.every(
        (c) => c.revokedAtMs == null && c.absoluteExpiresAtMs > time,
      ),
    ...pinStorage(() => snapshot.enrollment),
  };
  const resolveEnrollment = jest.fn(async () => [structuredClone(target)]);
  const consent = createRunGrantService({
    storage,
    resolveEnrollment,
    ...(everything && { resolveTools: async () => [] }),
    now: () => time,
    canUse: async () => allowed,
    getLimits: async () => ({ enabled: true, maxLifetimeHours: 1 }),
  });
  const offer = await consent.view(identity);
  await consent.confirm(identity, {
    expectedRevision: null,
    offerDigest: offer.offer!.digest,
    lifetimeHours: 1,
    ...(everything ? { allow: {}, everything: true as const } : { allow: { Files: [...tools] } }),
  });
  const resolveBearer = jest.fn(
    async (
      _request: Parameters<ScheduledMCPResourceBearerResolver>[0],
      _options: Parameters<ScheduledMCPResourceBearerResolver>[1],
    ): Promise<ScheduledMCPBearerResult> => ({
      state: 'ready',
      accessToken: 'resource-only',
      expiresAtMs: time + 60_000,
      issuer: target.resource.issuer!,
      audience: target.resource.audience!,
      resourceUrl: target.resource.url,
    }),
  );
  const host = createScheduledMCPBearerHost({
    authority: consent.authority,
    resolveEnrollment,
    resolveBearer,
    now: () => time,
  });
  const context = createMCPRequestContext();
  attach(context, host);
  const input = { context, config: serverConfig, user: caller, serverName: 'Files' };
  const call = (agentId = 'root', tools = ['echo']) =>
    resolveScheduledMCPBearerConfig({ ...input, selection: { agentId, tools } });
  return {
    host,
    context,
    input,
    call,
    consent,
    storage,
    resolveBearer,
    resolveEnrollment,
    snapshot,
    target,
    advance: (ms: number) => {
      time += ms;
    },
    deny: () => {
      allowed = false;
    },
    /** The agents stop selecting the tool the owner allowed. */
    dropTool: () => {
      for (const selection of target.permittedTools) selection.tools = ['other'];
    },
    revoke: () => consent.revoke(identity, snapshot.enrollment!.revision),
  };
}

it('defaults unattended direct-bearer connections to denial without contacting a browser or provider', async () => {
  const context = createMCPRequestContext();
  attach(context);
  await expect(
    resolveScheduledMCPBearerConfig({ context, config, user: caller, serverName: 'Files' }),
  ).rejects.toMatchObject({ failure: { reason: 'provider_missing' } });
});

it('can probe activation and owner-manual use while disabled, but never automatic invocation', async () => {
  const f = await bearerFixture();
  f.snapshot.enabled = false;
  const activation = createMCPRequestContext();
  // Readiness uses activation to validate re-enable before the write enables the row.
  attach(activation, f.host, 'activation');
  await expect(
    resolveScheduledMCPBearerConfig({ ...f.input, context: activation }),
  ).resolves.toMatchObject({ headers: { Authorization: 'Bearer resource-only' } });
  expect(f.resolveBearer).toHaveBeenCalledWith(
    expect.objectContaining({ stage: 'activation' }),
    expect.anything(),
  );
  const manual = createMCPRequestContext();
  attach(manual, f.host, 'invoke', { manual: true });
  await expect(
    resolveScheduledMCPBearerConfig({ ...f.input, context: manual }),
  ).resolves.toBeDefined();
  expect(f.resolveBearer).toHaveBeenLastCalledWith(
    expect.objectContaining({ stage: 'mint', manual: true }),
    expect.anything(),
  );
  f.advance(60_001);
  await expect(
    resolveScheduledMCPBearerConfig({ ...f.input, context: manual }),
  ).resolves.toBeDefined();
  await expect(f.call()).rejects.toMatchObject({ failure: { reason: 'binding_mismatch' } });
  const execution = createRunGrantExecution({
    storage: f.storage,
    loadAuthorization: async () => ({ authority: f.consent.authority }),
  });
  for (const allowed of [true, false]) {
    const resumed = createMCPRequestContext();
    await execution.attach(resumed, identity, 'resume', true, { manual: allowed });
    prepareScheduledMCPBearer({
      req: {
        user,
        ...asTurn({ scheduled: true }),
        body: { manual: !allowed, agent_id: 'untrusted' },
      },
      context: resumed,
      host: f.host,
    });
    const attempt = resolveScheduledMCPBearerConfig({ ...f.input, context: resumed });
    if (allowed) {
      await expect(attempt).resolves.toBeDefined();
      expect(f.resolveBearer).toHaveBeenLastCalledWith(
        expect.objectContaining({ manual: true, identity }),
        expect.anything(),
      );
    } else await expect(attempt).rejects.toMatchObject({ failure: { reason: 'binding_mismatch' } });
  }
  await f.revoke();
  await expect(
    resolveScheduledMCPBearerConfig({ ...f.input, context: manual }),
  ).rejects.toMatchObject({ failure: { reason: 'consent_revoked' } });
});

it('checks authority on every cache hit while minting once for root, child and preflight use', async () => {
  const f = await bearerFixture();
  await expect(resolveScheduledMCPBearerConfig(f.input)).resolves.toMatchObject({
    headers: { Authorization: 'Bearer resource-only' },
  });
  await f.call('root');
  await f.call('child');
  expect(f.resolveBearer).toHaveBeenCalledTimes(1);
  f.deny();
  await expect(f.call()).rejects.toMatchObject({ failure: { reason: 'rbac_denied' } });
  expect(f.resolveBearer).toHaveBeenCalledTimes(1);
});
it('admits a connection for the tools the owner allowed when the agents select more', async () => {
  const f = await bearerFixture();
  for (const selection of f.target.permittedTools) selection.tools.push('write');
  await expect(resolveScheduledMCPBearerConfig(f.input)).resolves.toMatchObject({
    headers: { Authorization: 'Bearer resource-only' },
  });
  // The tool the owner left out still cannot be used through that connection.
  await expect(f.call('root', ['write'])).rejects.toMatchObject({
    failure: { reason: 'tool_policy_denied' },
  });
  // And a connection is refused once the agents select none of what was allowed.
  f.dropTool();
  await expect(resolveScheduledMCPBearerConfig(f.input)).rejects.toMatchObject({
    failure: { reason: 'tool_policy_denied' },
  });
});

it('admits a connection for whatever the agents select now under a grant of the whole agent', async () => {
  const f = await bearerFixture(config, true);
  // None of the tools the agents had when the owner confirmed is selected any more.
  f.dropTool();
  await expect(resolveScheduledMCPBearerConfig(f.input)).resolves.toMatchObject({
    headers: { Authorization: 'Bearer resource-only' },
  });
  await expect(f.call('root', ['other'])).resolves.toMatchObject({
    headers: { Authorization: 'Bearer resource-only' },
  });
  f.deny();
  await expect(f.call('root', ['other'])).rejects.toMatchObject({
    failure: { reason: 'rbac_denied' },
  });
});

it('admits a connection to a server the agents select as a whole when the whole agent is allowed', async () => {
  // The resolver reports such a selection under its marker: there is no tool to list.
  const f = await bearerFixture(config, true, ['sys__all__sys']);
  expect(f.snapshot.enrollment).toMatchObject({
    everything: true,
    consents: [{ resource: { serverName: 'Files' } }],
  });
  await expect(resolveScheduledMCPBearerConfig(f.input)).resolves.toMatchObject({
    headers: { Authorization: 'Bearer resource-only' },
  });
  await expect(f.call('root', ['echo'])).resolves.toMatchObject({
    headers: { Authorization: 'Bearer resource-only' },
  });
});

it('admits a connection to a declared server the agents took up after the whole agent was allowed', async () => {
  const f = await bearerFixture(config, true);
  // As stored when the grant was made before the agents used this server.
  f.snapshot.enrollment!.consents = [];
  await expect(resolveScheduledMCPBearerConfig(f.input)).resolves.toMatchObject({
    headers: { Authorization: 'Bearer resource-only' },
  });
  await f.revoke();
  await expect(f.call()).rejects.toMatchObject({ failure: { reason: 'consent_revoked' } });
});

it('admits a connection under a grant of the whole server, whatever the agents select there now', async () => {
  // The owner ticked every tool on the server, in a grant that lists its tools.
  const f = await bearerFixture(config, false, ['sys__all__sys']);
  expect(f.snapshot.enrollment).not.toHaveProperty('everything');
  await expect(resolveScheduledMCPBearerConfig(f.input)).resolves.toMatchObject({
    headers: { Authorization: 'Bearer resource-only' },
  });
  // The agents go back to naming tools: all of them are within what was allowed.
  for (const selection of f.target.permittedTools) selection.tools = ['read', 'write'];
  await expect(resolveScheduledMCPBearerConfig(f.input)).resolves.toMatchObject({
    headers: { Authorization: 'Bearer resource-only' },
  });
  await expect(f.call('root', ['write'])).resolves.toMatchObject({
    headers: { Authorization: 'Bearer resource-only' },
  });
});

it('admits a connection for a named tool once the agents select its server as a whole', async () => {
  const f = await bearerFixture();
  for (const selection of f.target.permittedTools) selection.tools = ['sys__all__sys'];
  await expect(resolveScheduledMCPBearerConfig(f.input)).resolves.toMatchObject({
    headers: { Authorization: 'Bearer resource-only' },
  });
  // Still only the tool the owner named.
  await expect(f.call('root', ['write'])).rejects.toMatchObject({
    failure: { reason: 'tool_policy_denied' },
  });
});

it('renews after synthetic expiry without a session, retaining no login refresh credentials', async () => {
  const f = await bearerFixture();
  await f.call();
  f.advance(60_001);
  await f.call();
  expect(f.resolveBearer).toHaveBeenCalledTimes(2);
  expect(f.resolveBearer.mock.calls[0]).toEqual([
    expect.objectContaining({ stage: 'mint', identity, resource: f.target.resource }),
    { signal: expect.any(AbortSignal) },
  ]);
});
it.each(['revoke', 'expiry', 'selection', 'root', 'revision', 'resource'] as const)(
  'rejects %s after credential admission',
  async (mutation) => {
    const f = await bearerFixture();
    await f.call();
    if (mutation === 'revoke') await f.revoke();
    if (mutation === 'expiry') f.advance(3600_001);
    if (mutation === 'selection') f.dropTool();
    if (mutation === 'root') f.snapshot.agentId = 'other';
    if (mutation === 'revision') f.snapshot.configRevision++;
    if (mutation === 'resource') f.target.resource.url = 'https://other.test/mcp';
    await expect(f.call()).rejects.toMatchObject({ failure: { automaticReplay: false } });
    expect(f.resolveBearer).toHaveBeenCalledTimes(1);
  },
);
describe('whom a scheduled bearer is minted for', () => {
  const mismatch = { failure: { reason: 'binding_mismatch' } };
  /** The owner's scope attached for `as`, asked for a bearer on behalf of `user`. */
  const ask = async (
    as: Parameters<typeof attachScheduledMCPBearer>[5] | null,
    asked: { id: string } | undefined = caller,
  ) => {
    const f = await bearerFixture();
    const context = createMCPRequestContext();
    if (as === null) attachScheduledMCPBearer(context, identity, f.host);
    else attachScheduledMCPBearer(context, identity, f.host, 'invoke', undefined, as);
    const answer = resolveScheduledMCPBearerConfig({ ...f.input, context, user: asked });
    return { f, answer };
  };

  it("mints a tenant's bearer for the user the run carries, who has no tenant", async () => {
    expect(identity.tenantId).toBe('tenant');
    expect(caller).toMatchObject({ id: 'owner' });
    expect(caller).not.toHaveProperty('tenantId');
    const { f, answer } = await ask({ principal });
    await expect(answer).resolves.toMatchObject({
      headers: { Authorization: 'Bearer resource-only' },
    });
    expect(f.resolveBearer).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['in another tenant', { userId: 'owner', tenantId: 'other' }],
    ['in no tenant', { userId: 'owner' }],
    ['who is not the owner', { userId: 'other', tenantId: 'tenant' }],
  ])('mints nothing for a scope attached for a principal %s', async (_name, other) => {
    const { f, answer } = await ask({ principal: other }, { id: other.userId });
    await expect(answer).rejects.toMatchObject(mismatch);
    expect(f.resolveBearer).not.toHaveBeenCalled();
  });

  it('mints nothing for a scope attached for nobody, whatever the caller says of its user', async () => {
    // The owner's own record, tenant and all, is not a principal: only the host names one.
    for (const as of [null, {}, { manual: true }] as const) {
      const { f, answer } = await ask(as, user);
      await expect(answer).rejects.toMatchObject(mismatch);
      expect(f.resolveBearer).not.toHaveBeenCalled();
    }
  });

  it('mints nothing for a caller other than the principal, or for no caller', async () => {
    const other = await ask({ principal }, { id: 'other' });
    await expect(other.answer).rejects.toMatchObject(mismatch);
    const f = await bearerFixture();
    await expect(
      resolveScheduledMCPBearerConfig({ context: f.context, config, serverName: 'Files' }),
    ).rejects.toMatchObject(mismatch);
    expect(other.f.resolveBearer).not.toHaveBeenCalled();
    expect(f.resolveBearer).not.toHaveBeenCalled();
  });

  it('takes no principal from its caller', async () => {
    const f = await bearerFixture();
    const context = createMCPRequestContext();
    attachScheduledMCPBearer(context, identity, f.host);
    // What a caller cannot type, sent anyway: the scope was attached for nobody and stays so.
    const forged = { ...f.input, context, principal } as Parameters<
      typeof resolveScheduledMCPBearerConfig
    >[0];
    await expect(resolveScheduledMCPBearerConfig(forged)).rejects.toMatchObject(mismatch);
    expect(f.resolveBearer).not.toHaveBeenCalled();
  });

  it('takes the principal from the request that is being prepared', async () => {
    const f = await bearerFixture();
    const prepared = (as: { id: string; tenantId?: string }) => {
      const req = { user: as, ...asTurn({ scheduled: true }), body: {} };
      const context = createMCPRequestContext();
      prepareScheduledMCPBearer({
        req,
        context,
        host: f.host,
        executionContext: restoreExecutionContext(req, {
          userId: as.id,
          tenantId: as.tenantId,
          agent_id: 'root',
          scheduleId: 'schedule',
        }),
      });
      return resolveScheduledMCPBearerConfig({ ...f.input, context });
    };
    await expect(prepared(user)).resolves.toMatchObject({
      headers: { Authorization: 'Bearer resource-only' },
    });
  });
});

it('denies changed runtime routing, unknown child and mutation before minting', async () => {
  const f = await bearerFixture();
  await expect(f.call('unknown')).rejects.toMatchObject({
    failure: { reason: 'tool_policy_denied' },
  });
  await expect(f.call('root', ['write'])).rejects.toMatchObject({
    failure: { reason: 'tool_policy_denied' },
  });
  await expect(
    resolveScheduledMCPBearerConfig({
      ...f.input,
      config: { ...config, url: 'https://other.test/mcp' },
    }),
  ).rejects.toMatchObject({ failure: { reason: 'binding_mismatch' } });
  expect(f.resolveBearer).not.toHaveBeenCalled();
});
it('refuses tokens with changed issuer, audience, destination, expiry or header control bytes', async () => {
  for (const change of [
    { issuer: 'https://bad.test/' },
    { audience: 'other' },
    { resourceUrl: 'https://other.test/mcp' },
    { expiresAtMs: 0 },
    { accessToken: 'secret\r\nX-Evil: true' },
  ]) {
    const f = await bearerFixture();
    f.resolveBearer.mockResolvedValueOnce({
      state: 'ready',
      accessToken: 'resource-only',
      expiresAtMs: Date.now() + 60_000,
      issuer: f.target.resource.issuer!,
      audience: f.target.resource.audience!,
      resourceUrl: config.url!,
      ...change,
    });
    await expect(f.call()).rejects.toMatchObject({ failure: { reason: 'binding_mismatch' } });
  }
});
it('does not deliver a credential after authority is withdrawn during provider resolution', async () => {
  const f = await bearerFixture();
  f.resolveBearer.mockImplementationOnce(async () => {
    await f.revoke();
    return {
      state: 'ready',
      accessToken: 'private',
      expiresAtMs: Date.now() + 60_000,
      issuer: f.target.resource.issuer!,
      audience: f.target.resource.audience!,
      resourceUrl: config.url!,
    };
  });
  await expect(f.call()).rejects.toMatchObject({ failure: { reason: 'consent_revoked' } });
});
it('cancels a stalled adapter, does not disclose provider errors, and permits a later deliberate retry', async () => {
  const f = await bearerFixture();
  const controller = new AbortController();
  f.resolveBearer.mockImplementationOnce(() => new Promise(() => {}));
  const pending = resolveScheduledMCPBearerConfig({ ...f.input, signal: controller.signal });
  await new Promise((resolve) => setTimeout(resolve, 15));
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
});
it('withholds provider completion when request cleanup closes the occurrence during minting', async () => {
  const f = await bearerFixture();
  f.resolveBearer.mockImplementationOnce(async () => {
    f.context.cleanupStarted = true;
    return {
      state: 'ready',
      accessToken: 'resource-only',
      expiresAtMs: Date.now() + 60_000,
      issuer: f.target.resource.issuer!,
      audience: f.target.resource.audience!,
      resourceUrl: config.url!,
    };
  });
  await expect(f.call()).rejects.toMatchObject({ failure: { reason: 'binding_mismatch' } });
});

it('closes scheduled authority at request cleanup without closing unscheduled calls', async () => {
  const unscheduled = createMCPRequestContext();
  const scheduled = createMCPRequestContext();
  attach(scheduled);
  await cleanupMCPRequestContext(unscheduled);
  await cleanupMCPRequestContext(scheduled);
  expect(unscheduled.cleanupStarted).toBe(true);
  expect(scheduled.cleanupStarted).toBe(true);
  // A detached child's interactive call after its parent turn cleaned up keeps the declared config.
  await expect(
    resolveScheduledMCPBearerConfig({ context: unscheduled, config, user, serverName: 'Files' }),
  ).resolves.toBe(config);
  await expect(
    resolveScheduledMCPBearerConfig({ context: scheduled, config, user, serverName: 'Files' }),
  ).rejects.toMatchObject({
    name: 'ScheduledMCPBearerError',
    failure: { reason: 'binding_mismatch' },
  });
});

it('does not let one cancelled waiter cancel shared minting for a sibling', async () => {
  const f = await bearerFixture();
  let resolve!: (result: ScheduledMCPBearerResult) => void;
  const grant = new Promise<ScheduledMCPBearerResult>((done) => {
    resolve = done;
  });
  f.resolveBearer.mockImplementationOnce(() => grant);
  const controller = new AbortController();
  const first = resolveScheduledMCPBearerConfig({ ...f.input, signal: controller.signal });
  const second = resolveScheduledMCPBearerConfig(f.input);
  await new Promise((done) => setTimeout(done, 15));
  controller.abort();
  await expect(first).rejects.toMatchObject({ name: 'AbortError' });
  resolve({
    state: 'ready',
    accessToken: 'resource-only',
    expiresAtMs: Date.now() + 60_000,
    issuer: f.target.resource.issuer!,
    audience: f.target.resource.audience!,
    resourceUrl: config.url!,
  });
  await expect(second).resolves.toMatchObject({
    headers: { Authorization: 'Bearer resource-only' },
  });
  expect(f.resolveBearer).toHaveBeenCalledTimes(1);
});

it('uses requestHeaders Authorization precedence without losing declared resource binding', async () => {
  const definition: ParsedServerConfig = {
    ...config,
    headers: { Authorization: 'Bearer obsolete-static' },
    requestHeaders: {
      authorization: 'Bearer {{LIBRECHAT_OPENID_ACCESS_TOKEN}}',
      'X-Route': 'effective-route',
    },
  };
  const f = await bearerFixture(definition);
  const resolved = await f.call();
  expect(resolved).toMatchObject({
    headers: { authorization: 'Bearer resource-only', 'X-Route': 'effective-route' },
  });
  expect('headers' in resolved ? resolved.headers?.Authorization : undefined).toBeUndefined();
  expect('requestHeaders' in resolved).toBe(false);
  expect(f.resolveBearer).toHaveBeenCalledTimes(1);
});

it('maps adapter outages to retryable safe errors without exposing credential/provider details', async () => {
  const f = await bearerFixture();
  f.resolveBearer.mockRejectedValueOnce(new Error('SECRET provider response'));
  const result = await f.call().catch((error: Error) => error);
  expect(result).toMatchObject({ retryable: true, failure: { reason: 'dependency_unavailable' } });
  expect(String(result)).not.toContain('SECRET');
  await f.call();
});
it('preserves static, stored OAuth, and OBO sibling credential ownership', async () => {
  const f = await bearerFixture();
  for (const sibling of [
    { type: 'streamable-http', url: config.url },
    { ...config, obo: { scopes: 'obo-read' } },
    { ...config, oauth: { client_id: 'direct' } },
  ]) {
    const result = await resolveScheduledMCPBearerConfig({
      ...f.input,
      config: sibling as ParsedServerConfig,
    });
    expect(result).toBe(sibling);
  }
  expect(f.resolveBearer).not.toHaveBeenCalled();
  await expect(resolveScheduledMCPBearerConfig({ ...f.input, context: undefined })).resolves.toBe(
    config,
  );
});
it('blocks token placeholders outside Authorization even on an accepted destination', async () => {
  const f = await bearerFixture();
  const changed = {
    ...config,
    headers: { ...config.headers, 'X-Leak': '{{LIBRECHAT_OPENID_ACCESS_TOKEN}}' },
  };
  await expect(
    resolveScheduledMCPBearerConfig({ ...f.input, config: changed }),
  ).rejects.toMatchObject({ failure: { reason: 'binding_mismatch' } });
  expect(f.resolveBearer).not.toHaveBeenCalled();
});
it('restores the enrolled root after restart, never serializing the resource bearer in job metadata', async () => {
  const f = await bearerFixture();
  const metadata = {
    userId: user.id,
    tenantId: user.tenantId,
    scheduleId: identity.scheduleId,
    agent_id: identity.agentId,
  };
  const restored = restoreExecutionContext({ user }, metadata)!;
  const req = { user, ...asTurn({ scheduled: true }), body: {} };
  const context = createMCPRequestContext();
  prepareScheduledMCPBearer({ req, executionContext: restored, context, host: f.host });
  const invocation = bindScheduledMCPBearerInvocation(context, 'child', 'echo')!;
  await expect(invocation.resolve({ config, user, serverName: 'Files' })).resolves.toMatchObject({
    headers: { Authorization: 'Bearer resource-only' },
  });
  await f.revoke();
  await expect(invocation.resolve({ config, user, serverName: 'Files' })).rejects.toMatchObject({
    failure: { reason: 'consent_revoked' },
  });
  expect(JSON.stringify(metadata)).not.toContain('resource-only');
});
it('ignores forged ordinary scheduling payloads and keeps old incomplete resumes deny-only', async () => {
  prepareScheduledMCPBearer({ req: { user, body: { scheduleId: 'forged' } } });
  const context = createMCPRequestContext();
  prepareScheduledMCPBearer({ req: { user, ...asTurn({ scheduled: true }), body: {} }, context });
  await expect(
    resolveScheduledMCPBearerConfig({ context, config, user, serverName: 'Files' }),
  ).rejects.toMatchObject({ failure: { reason: 'provider_missing' } });
  const sibling = { type: 'streamable-http' as const, url: config.url! };
  await expect(
    resolveScheduledMCPBearerConfig({ context, config: sibling, user, serverName: 'Static' }),
  ).resolves.toBe(sibling);
});
it.each(['credential_rejected', 'resource_permission_denied'] as const)(
  'retires %s for the occurrence without auto-minting or tool replay',
  async (reason) => {
    const f = await bearerFixture();
    await f.call();
    rejectScheduledMCPBearer(f.context, 'Files', reason);
    await expect(f.call()).rejects.toMatchObject({
      failure: { reason, automaticReplay: false },
    });
    expect(f.resolveBearer).toHaveBeenCalledTimes(1);
  },
);

function probeDeps(): Parameters<typeof createScheduleMCPPreflight>[0] {
  return {
    getUser: async () => user,
    getRoleByName: async () =>
      ({ permissions: { [PermissionTypes.MCP_SERVERS]: { [Permissions.USE]: true } } }) as IRole,
    resolveAgentGraphAccess: async () => ({}) as never,
    getAgentGraphNodes: async (ids) =>
      ids.map((id) => ({ id, provider: 'test', model: 'test', tools: ['echo_mcp_Files'] })),
    getModelsConfig: async () => ({ test: ['test'] }),
    getAppConfig: async () =>
      ({ endpoints: { agents: { capabilities: [AgentCapabilities.tools] } } }) as AppConfig,
    ensureConfigServers: async () => ({}),
    getServerConfigs: async () => ({ Files: config }),
    findPluginAuthsByKeys: async () => [],
    connect: async (options) => {
      await resolveScheduledMCPBearerConfig({
        user,
        serverName: options.serverName,
        config,
        context: options.requestScopedConnections,
      });
      return {
        fetchToolsSnapshot: async () => ({
          tools: [{ name: 'echo', inputSchema: { type: 'object' as const } }],
          complete: true,
        }),
      };
    },
  };
}

it.each([false, true])(
  'uses a proposal only for activation and reads storage again for a run (edit %s)',
  async (edit) => {
    const f = await bearerFixture();
    const grant = {
      ...f.snapshot.enrollment!,
      ...(edit && {
        scheduleRevision: 1,
        replaces: { agentId: identity.agentId, configRevision: 0, revision: null },
      }),
    };
    f.snapshot.enrollment = null;
    const preflight = createScheduleMCPPreflight({ ...probeDeps(), scheduledBearerHost: f.host });
    const check = (stage: 'activation' | 'invoke' | 'resume') =>
      preflight('root', user, { scheduleId: identity.scheduleId, concurrency: 2, stage, grant });
    await expect(check('activation')).resolves.toEqual([{ server: 'Files', status: 'ready' }]);
    for (const stage of ['invoke', 'resume'] as const) {
      await expect(check(stage)).rejects.toMatchObject({
        outcomes: [expect.objectContaining({ reason: 'consent_missing' })],
      });
    }
  },
);

it.each([
  ['missing server', 'consent_missing', { consents: [] }],
  ['withdrawn', 'consent_revoked', { revokedAtMs: Date.now() }],
  ['expired', 'consent_expired', { absoluteExpiresAtMs: 0 }],
  ['another revision', 'binding_mismatch', { revision: 'other' }],
  ['edit without a basis', 'binding_mismatch', { scheduleRevision: 1 }],
  [
    'stale grant',
    'binding_mismatch',
    { scheduleRevision: 1, replaces: { agentId: 'root', configRevision: 0, revision: 'stale' } },
  ],
  [
    'stale schedule',
    'binding_mismatch',
    { scheduleRevision: 2, replaces: { agentId: 'root', configRevision: 1, revision: null } },
  ],
] as const)(
  'rejects a pending grant with %s even if a stored grant would allow it',
  async (_, reason, change) => {
    const f = await bearerFixture();
    const pending = Object.assign(structuredClone(f.snapshot.enrollment!), change);
    const context = createMCPRequestContext();
    attach(context, f.host, 'activation', { pending });
    await expect(resolveScheduledMCPBearerConfig({ ...f.input, context })).rejects.toMatchObject({
      failure: { reason },
    });
  },
);

it.each(['scheduleId', 'ownerId', 'tenantId', 'agentId'] as const)(
  'refuses a pending consent bound to another %s',
  async (field) => {
    const f = await bearerFixture();
    const pending = structuredClone(f.snapshot.enrollment!);
    pending.consents[0].identity[field] = 'other';
    const context = createMCPRequestContext();
    attach(context, f.host, 'activation', { pending });
    await expect(resolveScheduledMCPBearerConfig({ ...f.input, context })).rejects.toMatchObject({
      failure: { reason: 'binding_mismatch' },
    });
  },
);

it('checks the pending tool selection and rechecks access after the resolver returns', async () => {
  const f = await bearerFixture(config, false, ['echo', 'write']);
  const pending = structuredClone(f.snapshot.enrollment!);
  pending.consents[0].permittedTools = [{ agentId: 'root', tools: ['echo'] }];
  const context = createMCPRequestContext();
  attach(context, f.host, 'activation', { pending });
  await expect(
    resolveScheduledMCPBearerConfig({
      ...f.input,
      context,
      selection: { agentId: 'root', tools: ['echo', 'write'] },
    }),
  ).rejects.toMatchObject({ failure: { reason: 'tool_policy_denied' } });
  const ready = f.resolveBearer.getMockImplementation()!;
  f.resolveBearer.mockImplementationOnce(async (...args) => {
    f.deny();
    return ready(...args);
  });
  await expect(resolveScheduledMCPBearerConfig({ ...f.input, context })).rejects.toMatchObject({
    failure: { reason: 'rbac_denied' },
  });
});

it('uses the host adapter at scheduled preflight and preserves missing-adapter diagnosis', async () => {
  const f = await bearerFixture();
  const deps = { ...probeDeps(), scheduledBearerHost: f.host };
  await expect(
    createScheduleMCPPreflight(deps)('root', user, { scheduleId: 'schedule', concurrency: 2 }),
  ).resolves.toEqual([{ server: 'Files', status: 'ready' }]);
  await expect(
    createScheduleMCPPreflight({ ...deps, scheduledBearerHost: undefined })('root', user, {
      scheduleId: 'schedule',
      concurrency: 2,
    }),
  ).rejects.toMatchObject({ outcomes: [expect.objectContaining({ reason: 'provider_missing' })] });
});

describe('scheduled resource bearer with real MCP SDK and HTTP', () => {
  it.each(['consent_revoked', 'rbac_denied'] as const)(
    'preserves the original %s after real session setup and before required catalog reads',
    async (reason) => {
      let requests = 0;
      const server = await createOAuthMCPServer({
        onResourceRequest: (req) => {
          if (req.method !== 'DELETE') requests++;
        },
      });
      const definition: ParsedServerConfig = { ...config, url: server.url, requiresOAuth: false };
      const f = await bearerFixture(definition);
      server.issuedTokens.add('resource-only');
      server.tokenIssueTimes.set('resource-only', Date.now());
      const connection = await MCPConnectionFactory.create(
        {
          serverName: 'Files',
          serverConfig: definition,
          ephemeralConnection: true,
          useSSRFProtection: false,
        },
        { user, requestScopedConnections: f.context },
      );
      try {
        await connection.fetchToolsSnapshot();
        if (reason === 'consent_revoked') await f.revoke();
        else f.deny();
        const before = requests;
        const read = connection.fetchOrderedToolsSnapshot();
        await expect(read).rejects.toMatchObject({
          failure: { reason },
          outcomes: [expect.objectContaining({ server: 'Files', reason, automaticReplay: false })],
        });
        await expect(connection.fetchTools()).rejects.toMatchObject({ failure: { reason } });
        await expect(connection.refreshToolList()).rejects.toMatchObject({ failure: { reason } });
        expect(requests).toBe(before);
        expect(f.resolveBearer).toHaveBeenCalledTimes(1);
      } finally {
        await connection.dispose();
        await cleanupMCPRequestContext(f.context);
        MCPConnection.clearCooldown('Files');
        await server.close();
      }
    },
  );

  it.each(['revoke', 'expiry', 'automatic'] as const)(
    'withholds automatic session reopening after %s without replay',
    async (change) => {
      let requests = 0;
      const server = await createOAuthMCPServer({
        onResourceRequest: (req) => {
          if (req.method !== 'DELETE') requests++;
        },
      });
      const definition: ParsedServerConfig = { ...config, url: server.url, requiresOAuth: false };
      const f = await bearerFixture(definition);
      server.issuedTokens.add('resource-only');
      server.tokenIssueTimes.set('resource-only', Date.now());
      const connection = await MCPConnectionFactory.create(
        {
          serverName: 'Files',
          serverConfig: definition,
          ephemeralConnection: true,
          useSSRFProtection: false,
        },
        { user, requestScopedConnections: f.context },
      );
      try {
        await connection.fetchToolsSnapshot();
        if (change !== 'expiry') await f.revoke();
        else f.advance(60 * 60_000 + 1);
        const before = requests;
        if (change === 'automatic') {
          const connect = jest.spyOn(connection, 'connect');
          await connection['handleReconnection']();
          expect(connect).toHaveBeenCalledTimes(1);
          await expect(connect.mock.results[0].value).rejects.toMatchObject({
            failure: { reason: 'consent_revoked' },
          });
          connect.mockRestore();
        } else
          await expect(connection.connect()).rejects.toMatchObject({
            failure: { reason: change === 'revoke' ? 'consent_revoked' : 'consent_expired' },
          });
        // Teardown DELETE is permitted; initialize and catalog requests are withheld.
        expect(requests).toBe(before);
        expect(f.resolveBearer).toHaveBeenCalledTimes(1);
      } finally {
        await connection.dispose();
        await cleanupMCPRequestContext(f.context);
        MCPConnection.clearCooldown('Files');
        await server.close();
      }
    },
  );

  it('runs headlessly across expiry, reconnect and restart without replaying rejected calls', async () => {
    const seen: string[] = [];
    let calls = 0;
    const server = await createOAuthMCPServer({
      onResourceRequest: (req) => {
        if (req.headers.authorization) seen.push(req.headers.authorization);
      },
      echoHandler: (message) => {
        calls++;
        return message;
      },
    });
    const definition: ParsedServerConfig = {
      ...config,
      url: server.url,
      requiresOAuth: false,
      initTimeout: 1000,
    };
    const f = await bearerFixture(definition);
    let counter = 0;
    f.resolveBearer.mockImplementation(async () => {
      const token = `resource-${++counter}`;
      server.issuedTokens.add(token);
      server.tokenIssueTimes.set(token, Date.now());
      return {
        state: 'ready',
        accessToken: token,
        expiresAtMs: Date.now() + 60_000,
        issuer: f.target.resource.issuer!,
        audience: f.target.resource.audience!,
        resourceUrl: server.url,
      };
    });
    const flowManager = new FlowStateManager<MCPOAuthTokens | null>(
      new MockKeyv() as unknown as Keyv,
      { ci: true, ttl: 30000 },
    );
    const manager = new MCPManager();
    const registry = jest.spyOn(MCPServersRegistry, 'getInstance').mockReturnValue({
      isAppServerConfig: async () => false,
      isHiddenFromPrincipal: async () => false,
      resolveAllowlists: async () => ({
        allowedDomains: ['127.0.0.1'],
        allowedAddresses: [`127.0.0.1:${server.port}`],
        useSSRFProtection: false,
      }),
    } as unknown as MCPServersRegistry);
    const contexts = [f.context];
    const input = {
      user,
      serverName: 'Files',
      serverConfig: definition,
      requestScopedConnections: f.context,
      flowManager,
    };
    const call = (toolName = 'echo', agent = 'root') =>
      manager.callTool({
        ...input,
        provider: 'openai',
        toolName,
        toolArguments: { message: 'headless' },
        scheduledBearerInvocation: bindScheduledMCPBearerInvocation(
          input.requestScopedConnections,
          agent,
          toolName,
        ),
      });
    try {
      const connected = await manager.getConnection(input);
      expect(input.requestScopedConnections.connections.size).toBe(1);
      expect(manager.getUserConnections(user.id)).toBeUndefined();
      expect((await connected.fetchToolsSnapshot()).tools.map((tool) => tool.name)).toContain(
        'echo',
      );
      await call();
      await call('echo', 'child');
      expect(calls).toBe(2);
      expect(counter).toBe(1);
      f.advance(120_001);
      f.resolveBearer.mockImplementation(async () => {
        const token = `resource-${++counter}`;
        server.issuedTokens.add(token);
        server.tokenIssueTimes.set(token, Date.now());
        return {
          state: 'ready',
          accessToken: token,
          expiresAtMs: Date.now() + 180_000,
          issuer: f.target.resource.issuer!,
          audience: f.target.resource.audience!,
          resourceUrl: server.url,
        };
      });
      await call();
      expect(counter).toBe(2);
      expect(calls).toBe(3);
      await connected.disconnect();
      await call();
      expect(counter).toBe(2);
      expect(calls).toBe(4);
      await expect(call('write')).rejects.toMatchObject({
        failure: { reason: 'tool_policy_denied' },
      });
      expect(calls).toBe(4);
      server.issuedTokens.clear();
      await expect(call()).rejects.toMatchObject({
        failure: { reason: 'credential_rejected', automaticReplay: false },
      });
      expect(counter).toBe(2);
      expect(calls).toBe(4);
      await expect(call()).rejects.toMatchObject({ failure: { reason: 'credential_rejected' } });
      expect(counter).toBe(2);
      const resumed = createMCPRequestContext();
      contexts.push(resumed);
      prepareScheduledMCPBearer({
        req: { user, ...asTurn({ scheduled: true }), body: {} },
        context: resumed,
        host: f.host,
        executionContext: restoreExecutionContext(
          { user },
          {
            userId: user.id,
            tenantId: user.tenantId,
            scheduleId: identity.scheduleId,
            agent_id: 'root',
          },
        ),
      });
      input.requestScopedConnections = resumed;
      await call('echo', 'child');
      expect(counter).toBe(3);
      expect(calls).toBe(5);
      await f.revoke();
      await expect(call()).rejects.toMatchObject({ failure: { reason: 'consent_revoked' } });
      expect(calls).toBe(5);
      expect(server.tokenRequests).toEqual([]);
      expect(seen.some((header) => header.includes('resource-'))).toBe(true);
    } finally {
      await Promise.all(contexts.map((context) => cleanupMCPRequestContext(context)));
      registry.mockRestore();
      MCPConnection.clearCooldown('Files');
      await server.close();
    }
  });
  it.each([false, true])(
    'isolates cold and restored scheduled checkout from a warm browser pool, requestHeaders=%s',
    async (requestHeaders) => {
      const observed: string[] = [];
      const server = await createOAuthMCPServer({
        onResourceRequest: (req) => {
          if (req.headers.authorization) observed.push(req.headers.authorization);
        },
      });
      const definition: ParsedServerConfig = {
        ...config,
        url: server.url,
        requiresOAuth: false,
        ...(requestHeaders ? { headers: {}, requestHeaders: config.headers } : {}),
      };
      const f = await bearerFixture(definition);
      for (const token of ['browser-only', 'resource-only']) {
        server.issuedTokens.add(token);
        server.tokenIssueTimes.set(token, Date.now());
      }
      const manager = new MCPManager();
      const upstreamTokenProvider = jest.fn(async () => ({ access_token: 'browser-only' }));
      const registry = jest.spyOn(MCPServersRegistry, 'getInstance').mockReturnValue({
        isAppServerConfig: async () => false,
        isHiddenFromPrincipal: async () => false,
        resolveAllowlists: async () => ({
          allowedDomains: ['127.0.0.1'],
          allowedAddresses: [`127.0.0.1:${server.port}`],
          useSSRFProtection: false,
        }),
      } as unknown as MCPServersRegistry);
      const restored = createMCPRequestContext();
      const flowManager = new FlowStateManager<MCPOAuthTokens | null>(
        new MockKeyv() as unknown as Keyv,
        { ci: true, ttl: 30000 },
      );
      try {
        const browser = await manager.getConnection({
          user,
          serverName: 'Files',
          serverConfig: definition,
          upstreamTokenProvider,
        });
        expect(manager.getUserConnections(user.id)?.get('Files')).toBe(browser);
        upstreamTokenProvider.mockClear();
        prepareScheduledMCPBearer({
          req: { user, ...asTurn({ scheduled: true }), body: {} },
          context: restored,
          host: f.host,
          executionContext: restoreExecutionContext(
            { user },
            {
              userId: user.id,
              tenantId: user.tenantId,
              scheduleId: identity.scheduleId,
              agent_id: 'root',
            },
          ),
        });
        observed.length = 0;
        const connections: MCPConnection[] = [];
        for (const context of [f.context, restored]) {
          await manager.callTool({
            user,
            serverName: 'Files',
            serverConfig: definition,
            provider: 'openai',
            toolName: 'echo',
            toolArguments: { message: 'scoped' },
            flowManager,
            requestScopedConnections: context,
            upstreamTokenProvider,
            scheduledBearerInvocation: bindScheduledMCPBearerInvocation(context, 'child', 'echo'),
          });
          expect(context.connections.size).toBe(1);
          const connection = [...context.connections.values()][0] as MCPConnection;
          expect(connection).not.toBe(browser);
          connections.push(connection);
        }
        expect(connections[0]).not.toBe(connections[1]);
        expect(upstreamTokenProvider).not.toHaveBeenCalled();
        expect(f.resolveBearer).toHaveBeenCalledTimes(2);
        expect(observed.length).toBeGreaterThan(0);
        expect(observed.every((header) => header === 'Bearer resource-only')).toBe(true);
        expect(manager.getUserConnections(user.id)?.get('Files')).toBe(browser);
        await cleanupMCPRequestContext(f.context);
        expect(restored.connections.size).toBe(1);
        expect(await browser.isConnected()).toBe(true);
      } finally {
        await cleanupMCPRequestContext(f.context);
        await cleanupMCPRequestContext(restored);
        await manager.disconnectUserConnections(user.id);
        registry.mockRestore();
        MCPConnection.clearCooldown('Files');
        await server.close();
      }
    },
  );

  it.each(['invoke', 'resume'] as const)(
    'enforces the merged A3 ceiling with a B2 bearer at %s',
    async (stage) => {
      let calls = 0;
      const server = await createOAuthMCPServer({
        echoHandler: (message) => {
          calls++;
          return message;
        },
      });
      const definition: ParsedServerConfig = { ...config, url: server.url, requiresOAuth: false };
      const f = await bearerFixture(definition);
      server.issuedTokens.add('resource-only');
      server.tokenIssueTimes.set('resource-only', Date.now());
      const manager = new MCPManager();
      const registry = jest.spyOn(MCPServersRegistry, 'getInstance').mockReturnValue({
        isAppServerConfig: async () => false,
        isHiddenFromPrincipal: async () => false,
        resolveAllowlists: async () => ({
          allowedDomains: ['127.0.0.1'],
          allowedAddresses: [`127.0.0.1:${server.port}`],
          useSSRFProtection: false,
        }),
      } as unknown as MCPServersRegistry);
      const flowManager = new FlowStateManager<MCPOAuthTokens | null>(
        new MockKeyv() as unknown as Keyv,
        { ci: true, ttl: 30000 },
      );
      try {
        // As the tool is called in a run: for the user the run's config carries, who has no
        // tenant, under a grant and a bearer scope placed for the tenant's authenticated owner.
        const input = {
          user: caller,
          serverName: 'Files',
          serverConfig: definition,
          requestScopedConnections: f.context,
          flowManager,
        };
        const execution = createRunGrantExecution({
          storage: f.storage,
          loadAuthorization: async () => ({ authority: f.consent.authority }),
        });
        await execution.attach(f.context, identity, stage, true, { principal });
        const call = () =>
          manager.callTool({
            ...input,
            provider: 'openai',
            toolName: 'echo',
            toolArguments: { message: 'guarded' },
            scheduledBearerInvocation: bindScheduledMCPBearerInvocation(f.context, 'child', 'echo'),
            scheduledMCPInvocation: bindRunGrantInvocation(f.context, 'child', 'echo'),
          });
        await call();
        expect(calls).toBe(1);
        f.dropTool();
        await expect(call()).rejects.toMatchObject({ failure: { reason: 'tool_policy_denied' } });
        expect(calls).toBe(1);
        expect(server.tokenRequests).toEqual([]);
        expect(manager.getUserConnections(user.id)).toBeUndefined();
      } finally {
        registry.mockRestore();
        await cleanupMCPRequestContext(f.context);
        MCPConnection.clearCooldown('Files');
        await server.close();
      }
    },
  );

  it('retains effective request headers on an unrelated scheduled static sibling', async () => {
    const observed: Array<string | undefined> = [];
    const server = await createOAuthMCPServer({
      onResourceRequest: (req) => observed.push(req.headers['x-route'] as string | undefined),
    });
    server.issuedTokens.add('static-key');
    server.tokenIssueTimes.set('static-key', Date.now());
    const context = createMCPRequestContext();
    attach(context);
    let connection: MCPConnection | undefined;
    try {
      connection = await MCPConnectionFactory.create(
        {
          serverName: 'Static',
          useSSRFProtection: false,
          serverConfig: {
            type: 'streamable-http',
            url: server.url,
            headers: { Authorization: 'Bearer static-key' },
            requestHeaders: { 'X-Route': 'sibling-route' },
            requiresOAuth: false,
          },
        },
        { user, requestScopedConnections: context },
      );
      await connection.fetchToolsSnapshot();
      expect(observed.filter(Boolean)).toEqual(expect.arrayContaining(['sibling-route']));
      expect(observed.every((value) => value === 'sibling-route')).toBe(true);
    } finally {
      await connection?.dispose();
      await cleanupMCPRequestContext(context);
      await server.close();
    }
  });

  it('changes only Authorization at invocation, preserving expanded routing headers', async () => {
    process.env.B2_ROUTE = 'resolved-route';
    const observed: Array<string | undefined> = [];
    const server = await createOAuthMCPServer({
      onResourceRequest: (req) => observed.push(req.headers['x-route'] as string | undefined),
    });
    const definition: ParsedServerConfig = {
      ...config,
      url: server.url,
      requiresOAuth: false,
      headers: { ...config.headers, 'X-Route': '${B2_ROUTE}' },
    };
    const f = await bearerFixture(definition);
    server.issuedTokens.add('resource-only');
    server.tokenIssueTimes.set('resource-only', Date.now());
    const manager = new MCPManager();
    const registry = jest.spyOn(MCPServersRegistry, 'getInstance').mockReturnValue({
      isAppServerConfig: async () => false,
      isHiddenFromPrincipal: async () => false,
      resolveAllowlists: async () => ({
        allowedDomains: ['127.0.0.1'],
        allowedAddresses: [`127.0.0.1:${server.port}`],
        useSSRFProtection: false,
      }),
    } as unknown as MCPServersRegistry);
    try {
      await manager.callTool({
        user,
        serverName: 'Files',
        serverConfig: definition,
        provider: 'openai',
        toolName: 'echo',
        toolArguments: { message: 'routing' },
        requestScopedConnections: f.context,
        scheduledBearerInvocation: bindScheduledMCPBearerInvocation(f.context, 'root', 'echo'),
        flowManager: new FlowStateManager<MCPOAuthTokens | null>(
          new MockKeyv() as unknown as Keyv,
          { ttl: 30000, ci: true },
        ),
      });
      expect(observed.length).toBeGreaterThan(0);
      expect(observed.every((route) => route === 'resolved-route')).toBe(true);
    } finally {
      registry.mockRestore();
      await cleanupMCPRequestContext(f.context);
      MCPConnection.clearCooldown('Files');
      await server.close();
      delete process.env.B2_ROUTE;
    }
  });

  it('preflights a real protected resource without browser auth and preserves bearer rejection', async () => {
    const server = await createOAuthMCPServer();
    const definition: ParsedServerConfig = {
      ...config,
      url: server.url,
      requiresOAuth: false,
      initTimeout: 1000,
    };
    const f = await bearerFixture(definition);
    server.issuedTokens.add('resource-only');
    server.tokenIssueTimes.set('resource-only', Date.now());
    const manager = new MCPManager();
    const registry = jest.spyOn(MCPServersRegistry, 'getInstance').mockReturnValue({
      isAppServerConfig: async () => false,
      isHiddenFromPrincipal: async () => false,
      resolveAllowlists: async () => ({
        allowedDomains: ['127.0.0.1'],
        allowedAddresses: [`127.0.0.1:${server.port}`],
        useSSRFProtection: false,
      }),
    } as unknown as MCPServersRegistry);
    const flowManager = new FlowStateManager<MCPOAuthTokens | null>(
      new MockKeyv() as unknown as Keyv,
      { ttl: 30000, ci: true },
    );
    const deps: Parameters<typeof createScheduleMCPPreflight>[0] = {
      scheduledBearerHost: f.host,
      getUser: async () => user,
      getRoleByName: async () =>
        ({ permissions: { [PermissionTypes.MCP_SERVERS]: { [Permissions.USE]: true } } }) as IRole,
      resolveAgentGraphAccess: async () => ({}) as never,
      getAgentGraphNodes: async (ids) =>
        ids.map((id) => ({ id, provider: 'test', model: 'test', tools: ['echo_mcp_Files'] })),
      getModelsConfig: async () => ({ test: ['test'] }),
      getAppConfig: async () =>
        ({ endpoints: { agents: { capabilities: [AgentCapabilities.tools] } } }) as AppConfig,
      ensureConfigServers: async () => ({}),
      getServerConfigs: async () => ({ Files: definition }),
      findPluginAuthsByKeys: async () => [],
      connect: (options) => manager.getConnection({ ...options, flowManager }),
    };
    try {
      const preflight = createScheduleMCPPreflight(deps);
      await expect(
        preflight('root', user, { scheduleId: 'schedule', concurrency: 2 }),
      ).resolves.toEqual([{ server: 'Files', status: 'ready' }]);
      f.snapshot.enabled = false;
      for (const admission of [{ stage: 'activation' as const }, { manual: true }]) {
        await expect(
          preflight('root', user, { scheduleId: 'schedule', concurrency: 2, ...admission }),
        ).resolves.toEqual([{ server: 'Files', status: 'ready' }]);
      }
      await expect(
        preflight('root', user, { scheduleId: 'schedule', concurrency: 2 }),
      ).rejects.toMatchObject({
        outcomes: [expect.objectContaining({ reason: 'binding_mismatch' })],
      });
      f.snapshot.enabled = true;
      server.issuedTokens.clear();
      await expect(
        preflight('root', user, { scheduleId: 'schedule', concurrency: 2 }),
      ).rejects.toMatchObject({
        outcomes: [expect.objectContaining({ reason: 'credential_rejected' })],
      });
      expect(server.tokenRequests).toEqual([]);
    } finally {
      registry.mockRestore();
      MCPConnection.clearCooldown('Files');
      await server.close();
    }
  });

  it('denies the absent host before SDK setup can reuse browser credentials', async () => {
    let observed = 0;
    const server = await createOAuthMCPServer({
      onResourceRequest: () => {
        observed++;
      },
    });
    const context = createMCPRequestContext();
    attach(context);
    const session = jest.fn(async () => ({ access_token: 'browser-login' }));
    try {
      await expect(
        MCPConnectionFactory.create(
          {
            serverName: 'Files',
            serverConfig: { ...config, url: server.url },
            useSSRFProtection: false,
          },
          { user, requestScopedConnections: context, upstreamTokenProvider: session },
        ),
      ).rejects.toMatchObject({ failure: { reason: 'provider_missing' } });
      expect(session).not.toHaveBeenCalled();
      expect(observed).toBe(0);
    } finally {
      await cleanupMCPRequestContext(context);
      await server.close();
    }
  });
});

it('classifies a pre-transport RBAC denial without altering ordinary permission errors', async () => {
  const f = await bearerFixture();
  const invocation = bindScheduledMCPBearerInvocation(f.context, 'child', 'echo');
  expect(createMCPPermissionDeniedError(invocation, 'Files', config)).toMatchObject({
    failure: { reason: 'rbac_denied' },
  });
  expect(createMCPPermissionDeniedError(undefined, 'Files', config).message).toBe(
    'Forbidden: Insufficient MCP server permissions',
  );
});

it('cancels the occurrence-owned mint without aborting another occurrence or accepting late credentials', async () => {
  const f = await bearerFixture();
  const other = await bearerFixture();
  let deliver!: (value: ScheduledMCPBearerResult) => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const provider = new Promise<ScheduledMCPBearerResult>((resolve) => {
    deliver = resolve;
  });
  let mintSignal: AbortSignal | undefined;
  const token: ScheduledMCPBearerResult = {
    state: 'ready',
    accessToken: 'late-only',
    expiresAtMs: Date.now() + 60_000,
    issuer: f.target.resource.issuer!,
    audience: f.target.resource.audience!,
    resourceUrl: f.target.resource.url,
  };
  f.resolveBearer.mockImplementationOnce(async (_request, options) => {
    mintSignal = options.signal;
    entered();
    return provider;
  });
  const first = f.call().catch((error) => error);
  const sibling = f.call('child').catch((error) => error);
  try {
    await started;
    await quiesceMCPRequestContext(f.context);
    const abortedBeforeRelease = mintSignal?.aborted;
    const early = await Promise.race([
      Promise.all([first, sibling]),
      new Promise<string>((resolve) => setTimeout(() => resolve('still waiting'), 100)),
    ]);
    deliver(token);
    const outcomes = await Promise.all([first, sibling]);
    expect(abortedBeforeRelease).toBe(true);
    expect(early).not.toBe('still waiting');
    for (const error of outcomes) expect(error).toMatchObject({ name: 'AbortError' });
    await expect(other.call()).resolves.toMatchObject({
      headers: expect.objectContaining({ Authorization: 'Bearer resource-only' }),
    });
    await expect(f.call()).rejects.toMatchObject({ name: 'AbortError' });
    expect(f.resolveBearer).toHaveBeenCalledTimes(1);
  } finally {
    deliver(token);
    await Promise.all([first, sibling]);
    await cleanupMCPRequestContext(f.context);
    await cleanupMCPRequestContext(other.context);
  }
});

it('detaches stalled enrollment at the occurrence cutoff and withholds its late result', async () => {
  const f = await bearerFixture();
  let entered!: () => void, release!: (value: RunGrantTarget[]) => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const enrollment = new Promise<RunGrantTarget[]>((resolve) => {
    release = resolve;
  });
  f.resolveEnrollment.mockImplementationOnce(async () => {
    entered();
    return enrollment;
  });
  const result = f.call().catch((error) => error);
  try {
    await started;
    await quiesceMCPRequestContext(f.context);
    await expect(result).resolves.toMatchObject({ name: 'AbortError' });
    release([f.target]);
    expect(f.resolveBearer).not.toHaveBeenCalled();
  } finally {
    release([f.target]);
    await result;
    await cleanupMCPRequestContext(f.context);
  }
});

it('disposes a connection credential waiter without cancelling its sibling shared mint', async () => {
  const server = await createOAuthMCPServer();
  const definition: ParsedServerConfig = { ...config, url: server.url, requiresOAuth: false };
  const f = await bearerFixture(definition);
  let release!: (token: ScheduledMCPBearerResult) => void, entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const mint = new Promise<ScheduledMCPBearerResult>((resolve) => {
    release = resolve;
  });
  let mintSignal: AbortSignal | undefined;
  f.resolveBearer.mockImplementationOnce(async (_input, options) => {
    mintSignal = options.signal;
    entered();
    return mint;
  });
  const headers = createScheduledMCPBearerHeaderResolver({ ...f.input, config: definition });
  const first = new MCPConnection({
    serverName: 'Files',
    serverConfig: { ...definition, initTimeout: 30 },
    resolveRequestHeaders: headers,
  });
  const second = new MCPConnection({
    serverName: 'Files',
    serverConfig: { ...definition, initTimeout: 2000 },
    resolveRequestHeaders: headers,
  });
  const close = jest.spyOn(first['client'], 'close');
  server.issuedTokens.add('resource-only');
  server.tokenIssueTimes.set('resource-only', Date.now());
  const token: ScheduledMCPBearerResult = {
    state: 'ready',
    accessToken: 'resource-only',
    expiresAtMs: Date.now() + 60_000,
    issuer: f.target.resource.issuer!,
    audience: f.target.resource.audience!,
    resourceUrl: server.url,
  };
  const failed = first.connectClient().catch(async (error) => {
    await first.dispose();
    return error;
  });
  let sibling: Promise<void> | undefined;
  try {
    await started;
    sibling = second.connectClient();
    await expect(failed).resolves.toMatchObject({ message: expect.stringContaining('timeout') });
    expect(close).toHaveBeenCalled();
    expect(mintSignal?.aborted).toBe(false);
    expect(f.context.cleanupStarted).toBe(false);
    release(token);
    await sibling;
    await expect(second.fetchToolsSnapshot()).resolves.toMatchObject({ complete: true });
    expect(f.resolveBearer).toHaveBeenCalledTimes(1);
    await expect(first.request({ method: 'tools/list', params: undefined })).rejects.toThrow();
  } finally {
    release(token);
    await failed;
    await sibling?.catch(() => undefined);
    await first.dispose();
    await second.dispose();
    await cleanupMCPRequestContext(f.context);
    MCPConnection.clearCooldown('Files');
    await server.close();
  }
}, 10_000);
