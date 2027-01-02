import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import type { Transport } from '@modelcontextprotocol/client';
import type { IUser } from '@librechat/data-schemas';
import type { ProgramStart, ProgramStarter, StdioOptions } from './types';
import {
  fillProgram,
  namesAccount,
  readProgramParameters,
  readProgramValues,
  readSignInNames,
} from './program';
import { MCP_PLUGIN_SOURCE, processMCPEnv } from '~/utils/env';
import { MCPConnectionFactory } from './MCPConnectionFactory';
import { preProcessGraphTokens } from '~/utils/graph';

jest.mock('@modelcontextprotocol/client/stdio', () => {
  const actual = jest.requireActual('@modelcontextprotocol/client/stdio');
  return { ...actual, StdioClientTransport: jest.fn(actual.StdioClientTransport) };
});

const program = (rest: Partial<StdioOptions> & { source?: string } = {}): StdioOptions => ({
  type: 'stdio',
  command: 'program',
  args: [],
  ...rest,
});
const expires = Math.floor(Date.now() / 1000) + 3600;
const claims = Buffer.from(JSON.stringify({ exp: expires })).toString('base64url');
const user = {
  id: 'person',
  email: 'person@example.com',
  provider: 'openid',
  openidId: 'subject',
  federatedTokens: {
    access_token: 'access',
    id_token: `head.${claims}.signature`,
    expires_at: expires,
  },
} as unknown as IUser;
const body = { conversationId: 'chat', messageId: 'message', agentId: 'agent_one', model: 'big' };

describe('the values a program needs', () => {
  afterEach(() => {
    delete process.env.PROGRAM_TEST;
  });

  it('are those its settings name, and no others', () => {
    const declared = program({
      env: { ONE: '{{MINE}}', TWO: '{{LIBRECHAT_BODY_CONVERSATIONID}}' },
      args: ['{{LIBRECHAT_OPENID_ACCESS_TOKEN}}', '{{OTHER}}', '{{LIBRECHAT_USER_EMAIL}}'],
      customUserVars: {
        MINE: { title: '', description: '' },
        UNUSED: { title: '', description: '' },
      },
    });
    const customUserVars = { MINE: 'mine', UNUSED: 'unused', OTHER: 'not listed' };
    expect(readProgramValues({ declared, prepared: declared, user, body, customUserVars })).toEqual(
      {
        saved: { MINE: 'mine' },
        body: { conversationId: 'chat' },
        signIn: { LIBRECHAT_OPENID_ACCESS_TOKEN: 'access' },
      },
    );
    expect(namesAccount(declared)).toBe(true);
  });

  it('are none for settings that name none, and for a plugin', () => {
    const none = { signIn: {} };
    const plugin = program({
      source: MCP_PLUGIN_SOURCE,
      args: ['{{LIBRECHAT_OPENID_ACCESS_TOKEN}}'],
    });
    for (const declared of [program({ env: { ONE: '${PROGRAM_TEST}' } }), plugin]) {
      expect(readProgramValues({ declared, prepared: declared, user })).toEqual(none);
      expect(namesAccount(declared)).toBe(false);
    }
    expect(fillProgram(plugin, none)).toEqual(plugin);
  });

  it('include a name that a variable of this process holds', () => {
    const declared = program({ env: { ONE: '${PROGRAM_TEST}' } });
    process.env.PROGRAM_TEST = '{{LIBRECHAT_OPENID_ID_TOKEN}}';
    expect(readSignInNames(declared)).toEqual(['LIBRECHAT_OPENID_ID_TOKEN']);
  });

  it('say which part of a sign-in the person does not have', () => {
    const declared = program({
      args: ['{{LIBRECHAT_OPENID_ACCESS_TOKEN}}', '{{LIBRECHAT_GRAPH_ACCESS_TOKEN}}'],
    });
    const { signIn } = readProgramValues({ declared, prepared: declared });
    expect(signIn).toEqual({
      LIBRECHAT_OPENID_ACCESS_TOKEN: null,
      LIBRECHAT_GRAPH_ACCESS_TOKEN: null,
    });
    expect(fillProgram(declared, { signIn }).args).toEqual(declared.args);
  });

  it('are each filled in once, as they were sent', () => {
    const declared = program({ args: ['{{FIRST}}', '{{LAST}}'] });
    const signIn = { FIRST: 'Ada {{LAST}}', LAST: 'Lovelace' };
    expect(fillProgram(declared, { signIn }).args).toEqual(['Ada {{LAST}}', 'Lovelace']);
  });

  it('raise what an expired sign-in raises for every other server', () => {
    const declared = program({ args: ['{{LIBRECHAT_OPENID_ACCESS_TOKEN}}'] });
    const expired = {
      ...user,
      federatedTokens: { access_token: 'old', expires_at: 1 },
    } as unknown as IUser;
    const attempt = () => readProgramValues({ declared, prepared: declared, user: expired });
    const today = () => processMCPEnv({ options: declared, user: expired });
    const errors = [attempt, today].map((run) => {
      try {
        return run();
      } catch (error) {
        return error;
      }
    });
    expect(errors[0]).toBeInstanceOf(Error);
    expect(errors[0]).toEqual(errors[1]);
  });

  it('fill the settings in elsewhere as they are filled in here', async () => {
    process.env.PROGRAM_TEST = 'from the environment';
    const declared = program({
      env: {
        ALL: '${PROGRAM_TEST} {{MINE}} {{LIBRECHAT_USER_EMAIL}} {{LIBRECHAT_AGENT_ID}}',
        GRAPH: 'a {{LIBRECHAT_GRAPH_ACCESS_TOKEN}} b {{LIBRECHAT_GRAPH_ACCESS_TOKEN}} c',
        LEFT_OUT: '{{MAYBE}}',
        LITERAL: '{{UNKNOWN}}',
      },
      args: [
        '{{LIBRECHAT_BODY_MESSAGEID}}{{LIBRECHAT_BODY_PARENTMESSAGEID}}',
        '{{LIBRECHAT_OPENID_TOKEN}}/{{LIBRECHAT_OPENID_ID_TOKEN}}/{{LIBRECHAT_OPENID_USER_ID}}',
      ],
      customUserVars: {
        MINE: { title: '', description: '' },
        MAYBE: { title: '', description: '', optional: true },
      },
    });
    const prepared = await preProcessGraphTokens(declared, {
      user,
      graphTokenResolver: async () => ({
        access_token: 'graph $& token',
        token_type: 'Bearer',
        expires_in: 60,
        scope: '',
      }),
    });
    const customUserVars = { MINE: '${PROGRAM_TEST}' };
    const values = readProgramValues({ declared, prepared, user, body, customUserVars });
    const sent = JSON.parse(JSON.stringify(values));
    const { federatedTokens: _tokens, ...account } = user;
    expect(fillProgram(declared, sent, account)).toEqual(
      processMCPEnv({ options: prepared, user, body, customUserVars }),
    );
  });
});

describe('where a program starts', () => {
  const starts: ProgramStart[] = [];
  const refusing: Transport = {
    start: () => Promise.reject(new Error('not here')),
    send: async () => undefined,
    close: async () => undefined,
  };
  const basic = {
    serverName: 'echo',
    serverConfig: program({ args: ['{{MINE}}'], cwd: 'somewhere', env: { ONE: '1' } }),
  };
  const context = { user, customUserVars: { MINE: 'mine' }, connectionTimeout: 2000 };
  const make = (programs?: ProgramStarter) =>
    MCPConnectionFactory.create({ ...basic, programs }, context).catch((error: Error) => error);
  const MockTransport = jest.mocked(StdioClientTransport);

  afterEach(() => {
    MockTransport.mockClear();
    starts.length = 0;
  });

  it('is this process, with the command as it is filled in, unless something else is handed in', async () => {
    await make();
    expect(MockTransport.mock.calls[0]).toEqual([
      {
        command: 'program',
        args: ['mine'],
        cwd: 'somewhere',
        env: expect.objectContaining({ ONE: '1', PATH: process.env.PATH }),
      },
    ]);
    expect(Object.keys(MockTransport.mock.calls[0][0]).sort()).toEqual([
      'args',
      'command',
      'cwd',
      'env',
    ]);
  });

  it('passes the configured stderr to the program and leaves the default to the SDK', () => {
    for (const stderr of [undefined, 'pipe', 'ignore', 'inherit', 0, 3] as const) {
      expect(readProgramParameters(program({ stderr })).stderr).toBe(stderr);
    }
  });

  it('finds a program by its bare name, whose own variables count more than ours', () => {
    const { PATH } = process.env;
    expect(readProgramParameters(program({ command: 'node' }))).toMatchObject({
      command: 'node',
      env: { PATH },
    });
    const own = readProgramParameters(program({ command: 'node', env: { PATH: '/tools' } }));
    expect(own.env).toMatchObject({ PATH: '/tools' });
  });

  it('is up to what was handed in for every program, and only for programs', async () => {
    const handedIn: ProgramStarter = (start) => {
      starts.push(start);
      return refusing;
    };
    expect(await make(handedIn)).toBeInstanceOf(Error);
    expect(MockTransport).not.toHaveBeenCalled();
    expect(starts[0]).toMatchObject({
      user,
      serverName: 'echo',
      values: { signIn: {} },
      server: { command: 'program', args: ['mine'] },
    });
  });
});
