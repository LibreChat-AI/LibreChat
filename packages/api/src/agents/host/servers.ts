import { z } from 'zod';
import { logger } from '@librechat/data-schemas';
import { Constants } from 'librechat-data-provider';
import type { AllMethods, IUser, TokenMethods } from '@librechat/data-schemas';
import type { Router } from 'express';
import type { StoredSignInOptions, UserConnectionManager } from '~/mcp/UserConnectionManager';
import type { MCPPrincipal, ParsedServerConfig } from '~/mcp/types';
import type { Admitted, RunAnswers, RunAsker } from './question';
import type { RunServers, RunServerQuestion } from './context';
import type { StoredSignIn } from '~/mcp/MCPConnectionFactory';
import type { GraphTokenResolver } from '~/utils/graph';
import type { MCPOAuthTokens } from '~/mcp/oauth/types';
import type { FlowStateManager } from '~/flow/manager';
import type { RunSignInDependencies } from './signin';
import type { TicketLedger } from './ledger';
import { getServerCustomUserVars, getUserMCPAuthMap } from '~/mcp/auth';
import { getMCPServerGeneration } from '~/mcp/oauth/cleanup';
import { RunRefusal, runQuestion } from './question';
import { signsInWithSession } from '~/mcp/utils';
import { getPluginAuthMap } from '../auth';
import { issueRunTokens } from './signin';

/** Where the web process opens what a run needs to use an MCP server. */
export const RUN_SERVER_PATH = '/api/agents/host/server';

const serverQuestion = {
  server: z.string().min(1),
  generation: z.string().min(1),
  body: z
    .object({
      agentId: z.string().optional(),
      conversationId: z.string().optional(),
      messageId: z.string().optional(),
      parentMessageId: z.string().optional(),
    })
    .optional(),
  /** The token an API caller sent. For every other run the web process has its own. */
  caller: z
    .object({ access_token: z.string().min(1), expires_at: z.number().optional() })
    .optional(),
};
const serverRequest = runQuestion.extend({
  want: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('key'), id: z.string().min(1), mark: z.string().min(1) }),
    z.object({
      kind: z.literal('values'),
      plugins: z.array(z.string().startsWith(Constants.mcp_prefix)).min(1),
    }),
    z.object({ kind: z.literal('inspect'), server: z.string().min(1).optional() }),
    z.object({
      kind: z.literal('tokens'),
      ...serverQuestion,
      renew: z.boolean().optional(),
      rejected: z.string().nullable().optional(),
    }),
    z.object({ kind: z.literal('reject'), ...serverQuestion, rejected: z.string().min(1) }),
    z.object({ kind: z.literal('signIn'), ...serverQuestion }),
  ]),
});
type Want = z.infer<typeof serverRequest>['want'];

const keySchema = z.object({ key: z.string().nullable() });
const urlSchema = z.object({ url: z.string().nullable() });
const valuesSchema = z.record(z.string(), z.record(z.string(), z.string()));
/** A refresh token is not part of it, so it stays where it can be used. */
const tokensSchema: z.ZodType<MCPOAuthTokens> = z.object({
  access_token: z.string(),
  token_type: z.string(),
  expires_in: z.number().optional(),
  scope: z.string().optional(),
  obtained_at: z.number(),
  expires_at: z.number().optional(),
  credential_set_id: z.string().optional(),
  authorization_id: z.string().optional(),
  publication_generation: z.string().optional(),
});

/** The run process's side, for one run: a key is asked for once. */
export function createRunServers(ask: RunAsker): RunServers {
  const keys = new Map<string, Promise<string | null>>();
  const want = (question: Want, signal?: AbortSignal) =>
    ask(RUN_SERVER_PATH, { want: question }, signal);

  return {
    key: ({ id, mark }) => {
      const name = `${id}:${mark}`;
      const known = keys.get(name);
      if (known) return known;
      const key = want({ kind: 'key', id, mark }).then((answer) => keySchema.parse(answer).key);
      keys.set(name, key);
      key.catch(() => keys.delete(name));
      return key;
    },
    values: async (plugins) => valuesSchema.parse(await want({ kind: 'values', plugins })),
    inspect: async (server) => void (await want({ kind: 'inspect', server })),
    tokens: async (question, signal) =>
      tokensSchema.nullable().parse(await want({ kind: 'tokens', ...question }, signal)),
    reject: async (question) => void (await want({ kind: 'reject', ...question })),
    signIn: async (question, signal) =>
      urlSchema.parse(await want({ kind: 'signIn', ...question }, signal)).url,
  };
}

export interface RunServerDependencies extends Pick<RunSignInDependencies, 'readPerson' | 'issue'> {
  tickets: Pick<TicketLedger, 'claimRenewal'>;
  db: Pick<AllMethods, 'findPluginAuthsByKeys'> & TokenMethods;
  resolveServers: RunSignInDependencies['resolveServers'];
  /** Inspects a server again that did not answer the last time. */
  recover: (name: string, server: ParsedServerConfig, userId: string) => Promise<unknown>;
  getManager: () => Pick<UserConnectionManager, 'openStoredSignIn'>;
  resolveAllowlists: (
    who: Pick<MCPPrincipal, 'userId' | 'role'>,
  ) => Promise<StoredSignInOptions['allowlists']>;
  getFlows: () => FlowStateManager<MCPOAuthTokens | null>;
  getGraphToken: GraphTokenResolver;
  onCredentialsChanging: StoredSignInOptions['onOAuthCredentialsChanging'];
}

/**
 * The web side. The servers are the ones the run's user has, as this process resolves them, and a
 * sign-in is only used at the server that this process knows by the same name.
 */
export function addRunServerCalls(
  router: Router,
  answer: RunAnswers,
  deps: RunServerDependencies,
): void {
  const { findPluginAuthsByKeys, ...tokenMethods } = deps.db;

  /** A server whose address or sign-in is made from the user's own company sign-in needs that too. */
  async function withSession(
    { run, user }: Admitted,
    server: ParsedServerConfig,
    caller: RunServerQuestion['caller'],
  ): Promise<IUser> {
    if (!signsInWithSession(server)) return user;
    const tokens = await issueRunTokens(deps, run, user, { caller });
    return tokens ? Object.assign({}, user, { federatedTokens: tokens }) : user;
  }

  async function openSignIn(
    admitted: Admitted,
    { server: name, generation, body, caller }: RunServerQuestion,
  ): Promise<StoredSignIn> {
    const { userId, runId } = admitted.run;
    const { [name]: server } = await deps.resolveServers(userId, admitted.user);
    if (!server) throw new RunRefusal('server_not_allowed', runId);
    if (getMCPServerGeneration(server) !== generation)
      throw new RunRefusal('server_changed', runId);
    const { role } = admitted.user;
    const [allowlists, user, values] = await Promise.all([
      deps.resolveAllowlists({ userId, role }),
      withSession(admitted, server, caller),
      getUserMCPAuthMap({ userId, servers: [name], findPluginAuthsByKeys, throwOnError: true }),
    ]);
    return deps.getManager().openStoredSignIn({
      user,
      allowlists,
      tokenMethods,
      serverName: name,
      requestBody: body,
      serverConfig: server,
      flowManager: deps.getFlows(),
      graphTokenResolver: deps.getGraphToken,
      customUserVars: getServerCustomUserVars(values, name),
      onOAuthCredentialsChanging: deps.onCredentialsChanging,
    });
  }

  async function give(admitted: Admitted, want: Want): Promise<object | null> {
    const { userId, runId } = admitted.run;
    switch (want.kind) {
      case 'key': {
        const servers = await deps.resolveServers(userId, admitted.user);
        const server = Object.values(servers).find(({ dbId }) => dbId === want.id);
        if (!server) throw new RunRefusal('server_not_allowed', runId);
        if (server.secretMarks?.apiKey !== want.mark) throw new RunRefusal('server_changed', runId);
        return { key: server.apiKey?.key ?? null };
      }
      case 'values':
        return getPluginAuthMap({ userId, pluginKeys: want.plugins, findPluginAuthsByKeys });
      case 'inspect': {
        const servers = await deps.resolveServers(userId, admitted.user);
        if (want.server == null) return {};
        const { [want.server]: server } = servers;
        if (!server) throw new RunRefusal('server_not_allowed', runId);
        await deps.recover(want.server, server, userId);
        return {};
      }
      case 'tokens': {
        const { server, renew, rejected } = want;
        logger.info('[agent host] A run asks for tokens for an MCP server', {
          runId,
          renew,
          server,
          userId,
        });
        const signIn = await openSignIn(admitted, want);
        const tokens = await (renew ? signIn.renew(rejected) : signIn.current());
        return tokens && tokensSchema.parse(tokens);
      }
      case 'reject':
        await (await openSignIn(admitted, want)).reject(want.rejected);
        return {};
      case 'signIn':
        return { url: await (await openSignIn(admitted, want)).begin() };
    }
  }

  router.post(
    '/server',
    answer(serverRequest, (admitted, { want }) => give(admitted, want)),
  );
}
