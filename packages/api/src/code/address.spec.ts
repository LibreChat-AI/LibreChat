import axios from 'axios';
import { createServer } from 'node:http';
import { logger } from '@librechat/data-schemas';
import { ErrorTypes, EModelEndpoint, FileContext } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { AddressInfo } from 'node:net';
import type { CodeEnvironmentConfig } from '~/agents/execution';
import type { TurnCaller } from '~/agents/scope';
import {
  codeExecutionHeaders,
  getCodeExecutionBaseUrl,
  createCodeExecutionRouteKey,
  resolveCodeExecutionContext,
} from '~/agents/execution';
import { buildCodeEnvDownloadQuery } from '~/files/code/identity';
import { createCodeFileDeleter } from '~/files/code/delete';
import { mergeAccessibleCodeEnvironments } from './config';
import { checkStoredAddresses } from '~/app/stored';

const REFUSED = JSON.stringify({ type: ErrorTypes.CODE_ENVIRONMENT_REFUSED });
const OPERATOR = 'https://code.example.com/v1';
const originalEnv = process.env;
let warnings: string[];

type Entry = Partial<CodeEnvironmentConfig> & { baseURL: string };

const environment = (entry: Entry): CodeEnvironmentConfig => ({
  id: 'box',
  name: 'Box',
  type: 'managed',
  owner: 'deployment',
  ...entry,
});

/** The config served when librechat.yaml has `yaml` and stored documents make it `served`. */
function config(yaml: Entry[], served: Entry[], allowedAddresses?: string[]): AppConfig {
  const endpoints = (entries: Entry[]) => ({
    allowedAddresses,
    [EModelEndpoint.agents]: {
      statefulCodeSessions: {
        allowedEnvironments: ['user'],
        environments: entries.map(environment),
      },
    },
  });
  return {
    config: { endpoints: endpoints(yaml) },
    endpoints: endpoints(served),
  } as unknown as AppConfig;
}

const environmentsOf = (appConfig: AppConfig): CodeEnvironmentConfig[] =>
  appConfig.endpoints?.[EModelEndpoint.agents]?.statefulCodeSessions?.environments ?? [];

const run = (appConfig: AppConfig, environmentId?: string) =>
  resolveCodeExecutionContext({
    statefulSessions: true,
    environmentId,
    environments: environmentsOf(appConfig),
    userId: 'user-1',
  }).baseUrl;

beforeEach(() => {
  process.env = { ...originalEnv, CODEAPI_JWT_ENABLED: 'true' };
  delete process.env.CODEAPI_AUTH_PROVIDER;
  warnings = [];
  jest.spyOn(logger, 'warn').mockImplementation(((message: string) => {
    warnings.push(message);
    return logger;
  }) as typeof logger.warn);
});

afterEach(() => {
  process.env = originalEnv;
  jest.restoreAllMocks();
});

describe('stored code environments while requests carry a token', () => {
  it.each([OPERATOR, `${OPERATOR}/`, 'https://CODE.example.com:443/v1'])(
    'uses %s, an address librechat.yaml has',
    async (baseURL) => {
      const checked = await checkStoredAddresses(
        config([{ id: 'main', baseURL: OPERATOR }], [{ id: 'renamed', baseURL }]),
      );
      expect(run(checked, 'renamed')).toBe(baseURL.replace(/\/$/, ''));
    },
  );

  it('refuses any other address, public ones too, and says what to add', async () => {
    const checked = await checkStoredAddresses(
      config([{ id: 'main', baseURL: OPERATOR }], [{ baseURL: 'https://other.example.com/v1' }]),
    );
    expect(() => run(checked, 'box')).toThrow(new Error(REFUSED));
    expect(warnings).toEqual([
      expect.stringMatching(
        /"statefulCodeSessions\/box" is not available.*add this environment to endpoints\.agents\.statefulCodeSessions\.environments in librechat\.yaml/,
      ),
    ]);
  });

  it('never runs somewhere else instead', async () => {
    process.env.LIBRECHAT_CODE_BASEURL_STATEFUL = OPERATOR;
    const checked = await checkStoredAddresses(
      config([{ baseURL: OPERATOR }], [{ baseURL: 'https://moved.example.com/v1', default: true }]),
    );
    expect(() => run(checked, 'box')).toThrow(new Error(REFUSED));
    expect(() => run(checked)).toThrow(new Error(REFUSED));
  });

  it('decides by the address, whatever the document says', async () => {
    const checked = await checkStoredAddresses(
      config(
        [{ id: 'main', baseURL: OPERATOR }],
        [
          { id: 'main', baseURL: OPERATOR, refused: true },
          { id: 'box', baseURL: 'https://decided.example.com/v1', refused: false },
        ],
      ),
    );
    expect(run(checked, 'main')).toBe(OPERATOR);
    expect(() => run(checked, 'box')).toThrow(new Error(REFUSED));
  });

  it('keeps a machine its user paired, at the address librechat.yaml has now', async () => {
    const plane: Entry = {
      id: 'plane',
      type: 'attached',
      baseURL: OPERATOR,
      pairing: { allowPrincipalWorkers: true, tokenEnv: 'CODE_TOKEN' },
    };
    const deploymentConfig = config([plane], [plane]);
    const machine = {
      id: 'laptop',
      name: 'Laptop',
      type: 'attached' as const,
      owner: 'principal' as const,
      controlPlaneId: 'plane',
      workerId: 'laptop',
    };
    const serve = async (served: Entry[], savedURL: string) =>
      mergeAccessibleCodeEnvironments({
        appConfig: await checkStoredAddresses(config([plane], served)),
        deploymentConfig,
        actor: { userId: 'user-1' },
        registry: {
          listAccessibleConfigurations: async () => [{ ...machine, baseURL: savedURL }],
          listRegisteredIds: async () => ['laptop'],
        },
      });

    expect(run(await serve([plane], OPERATOR), 'laptop')).toBe(OPERATOR);
    expect(run(await serve([plane], 'https://before.example.com/v1'), 'laptop')).toBe(OPERATOR);
    const changed = { ...plane, baseURL: 'https://changed.example.com/v1' };
    expect(run(await serve([changed], OPERATOR), 'laptop')).toBe(OPERATOR);
  });

  it('sends nothing to a refused address when a file is deleted', async () => {
    const requests: string[] = [];
    const server = createServer((req, res) => {
      requests.push(req.url ?? '');
      res.end('{}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const remove = async (yaml: Entry[]) => {
      const checked = await checkStoredAddresses(config(yaml, [{ baseURL }]));
      const [entry] = environmentsOf(checked);
      const executionRouteKey = createCodeExecutionRouteKey('stateful', entry);
      const ref = {
        kind: 'user' as const,
        id: 'user-1',
        file_id: 'file',
        storage_session_id: 'session',
        executionProfile: 'stateful' as const,
        executionRouteKey,
      };
      return createCodeFileDeleter({
        httpClient: axios,
        getAuthHeaders: async () => ({ Authorization: 'Bearer token' }),
        getBaseUrl: getCodeExecutionBaseUrl,
        routeKey: createCodeExecutionRouteKey,
        profileHeaders: codeExecutionHeaders,
        downloadQuery: buildCodeEnvDownloadQuery,
        clearFileCodeEnvRefs: async () => true,
        logger,
      })({ user: { id: 'user-1' }, config: checked } as unknown as TurnCaller, {
        context: FileContext.execute_code,
        metadata: { codeEnvRefs: { [executionRouteKey]: ref } },
      });
    };
    try {
      await expect(remove([])).resolves.toBeUndefined();
      expect(requests).toEqual([]);
      await expect(remove([{ baseURL }])).resolves.toEqual({ deleted: true });
      expect(requests).toHaveLength(1);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('stored code environments without tokens', () => {
  beforeEach(() => {
    delete process.env.CODEAPI_JWT_ENABLED;
  });

  it('must be public, exempted or in librechat.yaml', async () => {
    const baseURL = 'http://10.0.0.9:3112/v1';
    const serve = async (yaml: Entry[], url: string, allowed?: string[]) =>
      run(await checkStoredAddresses(config(yaml, [{ baseURL: url }], allowed)), 'box');

    await expect(serve([], 'https://93.184.216.34/v1')).resolves.toBe('https://93.184.216.34/v1');
    await expect(serve([], baseURL, ['10.0.0.9:3112'])).resolves.toBe(baseURL);
    await expect(serve([{ id: 'other', baseURL }], baseURL)).resolves.toBe(baseURL);
    await expect(serve([], baseURL)).rejects.toThrow(new Error(REFUSED));
    expect(warnings).toEqual([
      expect.stringContaining('add "10.0.0.9:3112" to endpoints.allowedAddresses'),
    ]);
  });
});
