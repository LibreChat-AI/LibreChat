import type { Response } from 'express';
import type { TspiChatAccount, TspiUsersDeps } from './users';
import type { ServerRequest } from '~/types/http';
import { createTspiUsersHandlers } from './users';

const ADMIN_ID = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const DR_ID = 'bbbbbbbbbbbbbbbbbbbbbbbb';

type BrainCall = { method: string; url: string; body: Record<string, unknown> | null };

function brainUser(chatId: string, overrides: Record<string, unknown> = {}) {
  return {
    id: `brain-${chatId}`,
    email: null,
    display_name: null,
    status: 'active',
    platform_roles: [],
    row_version: 1,
    chat_user_ids: [chatId],
    workos_user_ids: [],
    memberships: [],
    doctor: null,
    ...overrides,
  };
}

function setup(options: { brain?: boolean; brainStatus?: Record<string, number> } = {}) {
  const accounts = new Map<string, TspiChatAccount>([
    [ADMIN_ID, { id: ADMIN_ID, name: 'Admin', email: 'admin@example.com', role: 'ADMIN' }],
    [
      DR_ID,
      {
        id: DR_ID,
        name: 'Dr A',
        email: 'dr@example.com',
        role: 'USER',
        tspiRole: 'clinic_staff',
        tspiClinicId: 'Inergis',
      },
    ],
  ]);
  const calls: BrainCall[] = [];
  const fetch = jest.fn(async (url: string, init: { method: string; body?: string }) => {
    const body = init.body ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    calls.push({ method: init.method, url, body });
    const forced = Object.entries(options.brainStatus ?? {}).find(([key]) =>
      `${init.method} ${url}`.includes(key),
    );
    if (forced) {
      return { ok: false, status: forced[1], statusText: 'x', json: async () => ({ code: 'X' }) };
    }
    const json =
      init.method === 'GET'
        ? {
            users: [brainUser(DR_ID)],
            clinics: [],
            vocabulary: {
              platform_roles: ['platform_admin'],
              clinic_roles: ['doctor'],
              capabilities: [],
              default_capabilities: { doctor: [], clinic_staff: [], clinic_admin: [] },
              user_statuses: [],
            },
          }
        : brainUser(DR_ID);
    return { ok: true, status: 200, json: async () => json };
  });
  const deps: TspiUsersDeps = {
    listAccounts: async () => [...accounts.values()],
    getAccount: async (id) => accounts.get(id) ?? null,
    updateAccount: jest.fn(async (id, change) => {
      const current = accounts.get(id);
      if (current) {
        accounts.set(id, { ...current, ...change });
      }
    }),
    countActiveAdmins: async () =>
      [...accounts.values()].filter((a) => a.role === 'ADMIN' && a.suspendedAt == null).length,
    endSessions: jest.fn(async () => undefined),
    deleteAccount: jest.fn(async (id: string) => {
      accounts.delete(id);
    }),
    brain:
      options.brain === false
        ? null
        : {
            baseUrl: 'https://brain.test',
            key: 'k',
            fetch: fetch as unknown as typeof globalThis.fetch,
          },
  };
  return { handlers: createTspiUsersHandlers(deps), deps, accounts, calls };
}

function call(
  handler: (req: ServerRequest, res: Response) => Promise<Response>,
  { id, body, as = ADMIN_ID }: { id?: string; body?: unknown; as?: string } = {},
) {
  const res = {
    statusCode: 0,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
  };
  const req = { params: { id }, body, user: { id: as, _id: as } } as unknown as ServerRequest;
  return handler(req, res as unknown as Response).then(() => res);
}

describe('TSPI admin users', () => {
  it('lists chat accounts with their Brain record', async () => {
    const { handlers } = setup();
    const res = await call(handlers.list);
    const body = res.body as { users: Array<{ id: string; brain: unknown }>; brain: unknown };
    expect(res.statusCode).toBe(200);
    expect(body.brain).toEqual({ connected: true, error: null });
    expect(body.users.find((u) => u.id === DR_ID)?.brain).toMatchObject({ status: 'active' });
    expect(body.users.find((u) => u.id === ADMIN_ID)?.brain).toBeNull();
  });

  it('still lists accounts when the Brain is down', async () => {
    const { handlers } = setup({ brainStatus: { 'GET https://brain.test': 503 } });
    const res = await call(handlers.list);
    expect(res.statusCode).toBe(200);
    expect((res.body as { brain: { connected: boolean } }).brain.connected).toBe(false);
  });

  it('applies the role template first, then the final Brain picture, with the actor', async () => {
    const { handlers, calls, accounts } = setup();
    const res = await call(handlers.update, {
      id: DR_ID,
      body: {
        chat: { tspiRole: 'clinician' },
        brain: {
          platformRoles: ['auditor'],
          memberships: [
            {
              clinicCode: 'INERGIS',
              role: 'doctor',
              capabilities: ['approve_treatment_plans'],
              status: 'active',
            },
          ],
        },
      },
    });
    expect(res.statusCode).toBe(200);
    expect(accounts.get(DR_ID)?.tspiRole).toBe('clinician');
    const writes = calls.filter((c) => c.method !== 'GET');
    expect(writes.map((c) => c.method)).toEqual(['PUT', 'PATCH']);
    expect(writes[0].body).toMatchObject({ chat_user_id: DR_ID, tspi_role: 'clinician' });
    expect(writes[1].body).toMatchObject({
      actor_chat_user_id: ADMIN_ID,
      platform_roles: ['auditor'],
      memberships: [{ clinic_code: 'INERGIS', role: 'doctor' }],
    });
  });

  it('provisions a user the Brain does not know before patching', async () => {
    const { handlers, calls } = setup({ brainStatus: { 'PATCH https://brain.test': 404 } });
    await call(handlers.update, { id: ADMIN_ID, body: { brain: { platformRoles: [] } } });
    const methods = calls.filter((c) => c.method !== 'GET').map((c) => c.method);
    expect(methods.slice(0, 2)).toEqual(['PATCH', 'PUT']);
  });

  it('reports a Brain failure without losing the chat change', async () => {
    const { handlers, accounts } = setup({ brainStatus: { 'PUT https://brain.test': 502 } });
    const res = await call(handlers.update, { id: DR_ID, body: { chat: { tspiRole: 'patient' } } });
    expect(res.statusCode).toBe(200);
    expect(accounts.get(DR_ID)?.tspiRole).toBe('patient');
    expect((res.body as { brainError: string }).brainError).toMatch(/HTTP 502/);
  });

  it('refuses bad input and unknown users', async () => {
    const { handlers } = setup();
    expect(
      (await call(handlers.update, { id: DR_ID, body: { chat: { tspiRole: 'god' } } })).statusCode,
    ).toBe(400);
    expect((await call(handlers.update, { id: DR_ID, body: { extra: 1 } })).statusCode).toBe(400);
    expect((await call(handlers.update, { id: 'nope', body: {} })).statusCode).toBe(404);
  });

  it('protects the caller and the last admin', async () => {
    const { handlers } = setup();
    const self = await call(handlers.update, {
      id: ADMIN_ID,
      body: { chat: { chatAdmin: false } },
    });
    expect(self.statusCode).toBe(403);
    expect((await call(handlers.deactivate, { id: ADMIN_ID })).statusCode).toBe(403);
    expect((await call(handlers.remove, { id: ADMIN_ID })).statusCode).toBe(403);
    const other = await call(handlers.remove, { id: ADMIN_ID, as: DR_ID });
    expect(other.statusCode).toBe(400);
  });

  it('deactivates in the chat and the Brain and ends sessions; activates again', async () => {
    const { handlers, deps, accounts, calls } = setup();
    expect((await call(handlers.deactivate, { id: DR_ID })).statusCode).toBe(200);
    expect(accounts.get(DR_ID)?.suspendedAt).toBeInstanceOf(Date);
    expect(deps.endSessions).toHaveBeenCalledWith(DR_ID);
    expect(calls.find((c) => c.method === 'PATCH')?.body).toMatchObject({ status: 'suspended' });

    expect((await call(handlers.activate, { id: DR_ID })).statusCode).toBe(200);
    expect(accounts.get(DR_ID)?.suspendedAt).toBeNull();
  });

  it('revokes in the Brain before deleting, and keeps the account if the Brain refuses', async () => {
    const down = setup({ brainStatus: { 'PATCH https://brain.test': 503 } });
    expect((await call(down.handlers.remove, { id: DR_ID })).statusCode).toBe(502);
    expect(down.deps.deleteAccount).not.toHaveBeenCalled();

    const up = setup();
    expect((await call(up.handlers.remove, { id: DR_ID })).statusCode).toBe(200);
    expect(up.calls.find((c) => c.method === 'PATCH')?.body).toMatchObject({
      status: 'revoked',
      memberships: [],
    });
    expect(up.deps.deleteAccount).toHaveBeenCalledWith(DR_ID);
  });

  it('works without a Brain connection for chat-only changes', async () => {
    const { handlers, accounts } = setup({ brain: false });
    const res = await call(handlers.update, { id: DR_ID, body: { chat: { name: 'Dr B' } } });
    expect(res.statusCode).toBe(200);
    expect(accounts.get(DR_ID)?.name).toBe('Dr B');
    const brainEdit = await call(handlers.update, {
      id: DR_ID,
      body: { brain: { platformRoles: [] } },
    });
    expect(brainEdit.statusCode).toBe(503);
  });
});
