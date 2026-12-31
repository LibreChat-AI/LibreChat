import express from 'express';
import { createServer } from 'node:http';
import type { ToolApprovalGrantBinding } from 'librechat-data-provider';
import type { IUser } from '@librechat/data-schemas';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { WorkerClaims } from '../responses/worker';
import type { RunHandoverRequest } from './handover';
import type { RunTicketClaims } from './ticket';
import type { RunApprovals } from './context';
import { createApprovalReader, createRunApprovals } from './approvals';
import { FIXED_APPROVAL_HEADER } from '~/schedules/resume';
import { createRunQueueRouter } from './queue';
import { createRunAsker } from './question';
import { withRunTicket } from './context';
import { mintRunTicket } from './ticket';

const token = 'service-token-'.repeat(4);
const signing = 'web-only-secret';
const run: RunTicketClaims = { runId: 'run-1', userId: 'user-1', tenantId: 'tenant-1' };
/** The run names a user of its own, whom nobody asks. */
const scope = { userId: 'user-2', tenantId: 'tenant-2', conversationId: 'chat-1' };
const owned = { userId: 'user-1', tenantId: 'tenant-1', conversationId: 'chat-1' };
const grant = (toolName: string, more?: Partial<ToolApprovalGrantBinding>) => ({
  agentId: 'agent-1',
  toolName,
  instanceName: toolName,
  binding: `binding-${toolName}`,
  scope: 'always' as const,
  serverName: 'plain',
  authKind: 'oauth' as const,
  oauthEpoch: 'first',
  consentBinding: null,
  canRemember: true,
  ...more,
});
const bindings = {
  one: grant('one'),
  two: grant('two'),
  three: grant('three'),
  once: grant('once', { scope: 'once', canRemember: false }),
};
const decisions = [
  { tool_call_id: 'one', decision: 'approve' },
  { tool_call_id: 'two', decision: 'reject' },
  { tool_call_id: 'three', decision: 'edit' },
  { tool_call_id: 'once', decision: 'approve' },
  { tool_call_id: 'constructor', decision: 'approve' },
];
const getJob = jest.fn();
const read = jest.fn();
const readApproved = createApprovalReader({ getJob });
const responses = { read };
const db = {
  getToolApprovalGrants: jest.fn<
    ReturnType<RunApprovals['getToolApprovalGrants']>,
    Parameters<RunApprovals['getToolApprovalGrants']>
  >(),
  rememberToolApprovalGrants: jest.fn(async () => undefined),
};
let server: Server;
let approvals: RunApprovals;

const resume = (body: object = {}, path = '/resume') =>
  ({
    path,
    user: { id: 'user-1' },
    headers: {},
    body: { conversationId: 'chat-1', decisions, ...body },
  }) as unknown as RunHandoverRequest;
const paused = (userId = 'user-1') => ({
  metadata: { userId, pendingAction: { toolApprovalBindings: bindings } },
});
const within = <T>(approved: string[] | undefined, work: () => Promise<T>) =>
  withRunTicket(mintRunTicket({ ...run, approved }, signing).ticket, work);

beforeAll(async () => {
  const app = express();
  const target = { url: '', token };
  const settings = {
    tokens: [token],
    host: target,
    web: target,
    queueTimeoutMs: 1000,
    tokenTimeoutMs: 1000,
    ticketGraceMs: 1000,
    programPingMs: 15_000,
    programIdleMs: 45_000,
    chargeAwayMs: 1000,
    chargeFailedMs: 1000,
  };
  app.use(
    '/api/agents/host',
    createRunQueueRouter({
      settings: () => settings,
      service: { enqueue: jest.fn(), expediteCompletionWakeups: jest.fn(), fillPlace: jest.fn() },
      signingSecret: () => signing,
      tickets: {
        read: async () => undefined,
        end: jest.fn(),
        follow: jest.fn(),
        claimRenewal: jest.fn(),
      },
      signIn: {
        isBanned: async () => false,
        issue: jest.fn(),
        exchange: jest.fn(),
        limited: jest.fn(),
        readPerson: jest.fn(),
        getConfig: jest.fn(),
        resolveServers: jest.fn(),
        isTrusted: jest.fn(),
        env: { GRAPH_API_SCOPES: undefined },
        db: {
          findUser: async () => ({ tenantId: 'tenant-1', role: 'USER' }) as IUser,
          isAgentTriggerPrincipalActive: async () => true,
        },
        jobs: { getGenerationSettlementState: jest.fn() },
        responses: { readState: jest.fn() },
      },
      approvals: { db },
    }),
  );
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  target.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  approvals = createRunApprovals(createRunAsker(settings));
});

afterAll(() => new Promise((resolve) => server.close(resolve)));

beforeEach(() => {
  getJob.mockReset().mockResolvedValue(paused());
  read.mockReset();
  db.getToolApprovalGrants.mockReset();
  db.rememberToolApprovalGrants.mockClear();
});

describe('what a person approved for later calls', () => {
  it('is read for the user of the ticket, and tells no sign-in from one that is unknown', async () => {
    db.getToolApprovalGrants.mockResolvedValue([
      { binding: 'binding-one', approved: true, oauthEpoch: null, consentBinding: 'binding-one' },
      { binding: 'binding-two', approved: false, oauthEpoch: undefined },
    ]);
    const statuses = await within(undefined, () =>
      approvals.getToolApprovalGrants(scope, [bindings.one, bindings.two]),
    );
    expect(statuses).toEqual([
      { binding: 'binding-one', approved: true, oauthEpoch: null, consentBinding: 'binding-one' },
      { binding: 'binding-two', approved: false },
    ]);
    const [[asked, grants]] = db.getToolApprovalGrants.mock.calls;
    expect(asked).toEqual(owned);
    expect(grants).toEqual([
      expect.objectContaining({ toolName: 'one', oauthEpoch: 'first', consentBinding: null }),
      expect.objectContaining({ toolName: 'two' }),
    ]);
  });

  it('remembers an always approval from the fixed schedule’s paused job', async () => {
    getJob.mockResolvedValue(null);
    const req = resume();
    req.headers[FIXED_APPROVAL_HEADER] = 'schedule';
    const readFixed = jest.fn().mockResolvedValue(paused());
    const approved = await createApprovalReader({ getJob }, readFixed)(req);
    await expect(
      within(approved, () => approvals.rememberToolApprovalGrants(owned, [bindings.one])),
    ).resolves.toBeUndefined();
    readFixed.mockResolvedValue(null);
    await expect(createApprovalReader({ getJob }, readFixed)(req)).resolves.toBeUndefined();
  });

  it('is stored where they approved it as they let the run go on', async () => {
    const approved = await readApproved(resume());
    expect(approved).toHaveLength(1);
    await within(approved, () => approvals.rememberToolApprovalGrants(scope, [bindings.one]));
    expect(db.rememberToolApprovalGrants).toHaveBeenCalledWith(owned, [
      expect.objectContaining({ toolName: 'one', scope: 'always' }),
    ]);
  });

  it('is stored for the tool of a plugin that they allowed for good', async () => {
    const ofPlugin = { ...grant('web_search', { serverName: undefined, authKind: 'other' }) };
    const forCall = {
      callId: 'four',
      card: 'own',
      agentId: 'agent-1',
      group: 'web_search',
      grants: [ofPlugin],
      always: true,
    };
    const job = paused();
    getJob.mockResolvedValue({
      metadata: {
        ...job.metadata,
        pendingAction: { ...job.metadata.pendingAction, pluginToolBindings: [forCall] },
      },
    });
    const yes = { tool_call_id: 'four', decision: 'approve' };
    const store = async (decision: object) =>
      within(await readApproved(resume({ decisions: [decision] })), () =>
        approvals.rememberToolApprovalGrants(scope, [ofPlugin]),
      );
    await expect(store(yes)).rejects.toMatchObject({ code: 'approval_not_allowed' });
    /** A card that could belong to more than one call says nothing about later ones. */
    forCall.card = 'unclear';
    await expect(store({ ...yes, scope: 'always' })).rejects.toMatchObject({
      code: 'approval_not_allowed',
    });
    forCall.card = 'own';
    expect(db.rememberToolApprovalGrants).not.toHaveBeenCalled();
    await store({ ...yes, scope: 'always' });
    expect(db.rememberToolApprovalGrants).toHaveBeenCalledWith(owned, [
      expect.objectContaining({ toolName: 'web_search', scope: 'always' }),
    ]);
  });

  it.each([
    ['refused', [bindings.two]],
    ['changed', [bindings.three]],
    ['allowed for one call', [bindings.once]],
    ['approved with another one that was not', [bindings.one, bindings.two]],
    ['approved for another connection', [grant('one', { binding: 'other' })]],
    ['approved under another sign-in', [grant('one', { oauthEpoch: 'second' })]],
    ['approved before it was withdrawn', [grant('one', { revocation: 'later' })]],
  ])('is not stored for a call that was %s', async (_name, grants) => {
    const approved = await readApproved(resume());
    await expect(
      within(approved, () => approvals.rememberToolApprovalGrants(scope, grants)),
    ).rejects.toMatchObject({ code: 'approval_not_allowed' });
    expect(db.rememberToolApprovalGrants).not.toHaveBeenCalled();
  });

  it('is not stored for another chat, or by a run that nobody let go on', async () => {
    const approved = await readApproved(resume());
    const other = { ...scope, conversationId: 'chat-2' };
    const remember = (to: typeof scope) => () =>
      approvals.rememberToolApprovalGrants(to, [bindings.one]);
    const refused = { code: 'approval_not_allowed' };
    await expect(within(approved, remember(other))).rejects.toMatchObject(refused);
    await expect(within(undefined, remember(scope))).rejects.toMatchObject(refused);
    expect(db.rememberToolApprovalGrants).not.toHaveBeenCalled();
  });
});

describe('the approvals in a ticket', () => {
  it('are none for a new turn, an answer without decisions and the job of somebody else', async () => {
    await expect(readApproved(resume({}, '/'))).resolves.toBeUndefined();
    await expect(readApproved(resume({ decisions: undefined }))).resolves.toBeUndefined();
    expect(getJob).not.toHaveBeenCalled();
    getJob.mockResolvedValue(paused('user-2'));
    await expect(readApproved(resume())).resolves.toBeUndefined();
    getJob.mockResolvedValue(null);
    await expect(readApproved(resume())).resolves.toBeUndefined();
    getJob.mockRejectedValue(new Error('redis is away'));
    await expect(readApproved(resume())).resolves.toBeUndefined();
  });

  it('are those of the stored decision for a queued response that goes on', async () => {
    const claims = {
      userId: 'user-1',
      tenantId: 'tenant-1',
      responseId: 'response-1',
      sourceKeyId: 'key-1',
    };
    const resumed: WorkerClaims = {
      ...claims,
      purpose: 'responses_resume',
      intentId: 'intent-1',
      generationCreatedAt: 1,
      providerExecutionId: 'execution-1',
    };
    read.mockResolvedValue({
      conversationId: 'chat-1',
      review: { pendingActionJSON: JSON.stringify({ toolApprovalBindings: bindings }) },
      resume: { decisionJSON: JSON.stringify({ actionId: 'action-1', decisions }) },
    });
    const req = resume({}, '/');
    await expect(
      readApproved(req, { claims: { ...claims, purpose: 'responses_background' }, responses }),
    ).resolves.toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    await expect(readApproved(req, { claims: resumed, responses })).resolves.toEqual(
      await readApproved(resume()),
    );
    expect(read).toHaveBeenCalledWith(resumed, 'response-1');
  });
});
