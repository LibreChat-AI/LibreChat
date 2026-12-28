import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import {
  logger,
  createMethods,
  createModels,
  createBrowserSetupBackend,
} from '@librechat/data-schemas';
import {
  browserSetupRequestHash,
  signBrowserSetupProof,
  isBrowserEnrollmentApproval,
  isBrowserEnrollmentStatusRequest,
  isBrowserEnrollmentRedemption,
  signBrowserEnrollmentRedemption,
} from '@librechat/code/browser-enrollment';
import type {
  BrowserSetupProof,
  BrowserEnrollmentRequest,
  BrowserEnrollmentApproval,
} from '@librechat/code/browser-enrollment';
import type { AppConfig } from '@librechat/data-schemas';
import type { Response } from 'supertest';
import type { Express } from 'express';
import { createCodeEnvironmentRegistry } from '../environments';
import { createSameOriginGuard } from '~/middleware/origin';
import { createCodeSetupRouter } from './router';
import { createSetupPolicy } from './policy';

const identity = generateKeyPairSync('ed25519');
const publicKey = identity.publicKey.export({ type: 'spki', format: 'pem' }).toString();
const privateKey = identity.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const other = generateKeyPairSync('ed25519');
const otherPrivateKey = other.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const instance = 'https://chat.example.test/base';

function config(): AppConfig {
  return {
    endpoints: {
      agents: {
        statefulCodeSessions: {
          principalWorkers: {
            enabled: true,
            maxPerUser: 1,
            browserSetup: {
              enabled: true,
              instance,
              maxPending: 2,
              maxPerIp: 2,
              requestsPerMinute: 1200,
              requestsPerIpMinute: 120,
              proofWindowMs: 60_000,
              maxProofsPerAttempt: 1024,
              reconcileIntervalMs: 10_000,
              retentionMs: 86_400_000,
            },
          },
          environments: [
            {
              id: 'code-api',
              name: 'Code API',
              type: 'attached',
              owner: 'deployment',
              baseURL: 'https://code.example.test/v1',
              pairing: { tokenEnv: 'CODE_SETUP_TEST_ADMIN', allowPrincipalWorkers: true },
            },
          ],
        },
      },
    },
  } as AppConfig;
}

function setupRequest(): BrowserEnrollmentRequest {
  return {
    version: 1,
    instance,
    attemptId: randomBytes(32).toString('base64url'),
    createdAt: new Date().toISOString(),
    publicKey,
    machineName: 'Browser worker',
    workspace: { type: 'private' },
    allowWorkspaceWrites: false,
    allowWorkspaceCommands: false,
  };
}

function body(
  input: BrowserEnrollmentRequest,
  operation: BrowserSetupProof['operation'] = 'setup.start',
  changes: Partial<BrowserSetupProof> = {},
  signingKey = privateKey,
) {
  const proof: BrowserSetupProof = {
    operation,
    instance: input.instance,
    attemptId: input.attemptId,
    requestHash: browserSetupRequestHash(input),
    timestamp: new Date().toISOString(),
    nonce: randomBytes(32).toString('base64url'),
    ...changes,
  };
  return { request: input, proof, signature: signBrowserSetupProof(signingKey, proof) };
}

/**
 * The CLI never retries a failed setup request in-process: any non-OK response ends the run with
 * the saved key and attempt intact, and rerunning the same command resumes through capabilities,
 * start and complete. Tests allow a few reruns, and only for `SETUP_BUSY`.
 */
const cliReruns = 3;

function busy(response: Response): boolean {
  return response.status === 409 && response.body?.code === 'SETUP_BUSY';
}

async function complete(
  server: Express,
  input: BrowserEnrollmentRequest,
  redemptionSignature: string,
): Promise<Response> {
  return await request(server)
    .post('/api/code-environments/setup/complete')
    .send({ ...body(input, 'setup.complete'), redemptionSignature });
}

async function resume(
  server: Express,
  input: BrowserEnrollmentRequest,
  redemptionSignature: string,
): Promise<Response> {
  const capabilities = await request(server).get('/api/code-environments/setup/capabilities');
  if (capabilities.status !== 200) return capabilities;
  const started = await request(server)
    .post('/api/code-environments/setup/start')
    .send(body(input));
  if (started.status !== 200 || !['approved', 'completed'].includes(started.body.status))
    return started;
  return await complete(server, input, redemptionSignature);
}

async function completeLikeCli(
  server: Express,
  input: BrowserEnrollmentRequest,
  redemptionSignature: string,
): Promise<Response> {
  let response = await complete(server, input, redemptionSignature);
  for (let rerun = 0; rerun < cliReruns && busy(response); rerun++)
    response = await resume(server, input, redemptionSignature);
  return response;
}

describe('browser setup HTTP protocol boundary', () => {
  let mongo: MongoMemoryServer;
  let owner: string;
  let base: AppConfig;
  let support = true;
  let refreshCount = 0;
  const lifetimes: AbortController[] = [];
  let approval: BrowserEnrollmentApproval | undefined;
  let completed = false;
  let credentialExpiresAt: string;
  const previous = {
    jwt: process.env.CODEAPI_JWT_ENABLED,
    key: process.env.CODEAPI_JWT_PRIVATE_KEY,
    token: process.env.CODE_SETUP_TEST_ADMIN,
  };
  beforeAll(async () => {
    process.env.CODEAPI_JWT_ENABLED = 'true';
    process.env.CODEAPI_JWT_PRIVATE_KEY = privateKey;
    process.env.CODE_SETUP_TEST_ADMIN = 'server-only-administrator';
    mongo = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
    await mongoose.connect(mongo.getUri(), { autoIndex: false, autoCreate: false });
    createModels(mongoose);
  });
  beforeEach(async () => {
    await mongoose.connection.dropDatabase();
    await createMethods(mongoose).seedDefaultRoles();
    const user = await mongoose.models.User.create({
      name: 'Signed-in owner',
      email: 'setup@example.test',
      provider: 'local',
      emailVerified: true,
      termsAccepted: true,
      role: 'USER',
    });
    refreshCount = 0;
    owner = user._id.toString();
    base = config();
    support = true;
    approval = undefined;
    completed = false;
    credentialExpiresAt = new Date(Date.now() + 900_000).toISOString();
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (
        init?.redirect !== 'error' ||
        new Headers(init?.headers).get('Authorization') !== 'Bearer server-only-administrator'
      ) {
        throw new Error('Invalid administrator transport');
      }
      if (String(url).endsWith('/capabilities'))
        return Response.json(
          support ? { browserEnrollmentVersion: 1, serverId: 'https://code.example.test' } : {},
          { status: support ? 200 : 404 },
        );
      const payload: unknown = JSON.parse(String(init?.body));
      if (String(url).endsWith('/status')) {
        if (!isBrowserEnrollmentStatusRequest(payload))
          throw new Error('Invalid upstream status request');
        return approval
          ? Response.json({
              protocolVersion: 1,
              workerId: approval.workerId,
              status: completed ? 'completed' : 'pending',
            })
          : Response.json({}, { status: 409 });
      }
      if (String(url).endsWith('/redeem')) {
        if (!isBrowserEnrollmentRedemption(payload)) throw new Error('Invalid upstream redemption');
        completed = true;
        return Response.json({
          protocolVersion: 1,
          workerId: approval!.workerId,
          credential: 'key-bound-credential-that-is-long-enough',
          expiresAt: credentialExpiresAt,
        });
      }
      if (!isBrowserEnrollmentApproval(payload)) throw new Error('invalid upstream approval');
      approval = payload;
      return Response.json(payload);
    });
  });
  afterEach(() => {
    lifetimes.splice(0).forEach((controller) => controller.abort());
    jest.restoreAllMocks();
  });
  afterAll(async () => {
    for (const [name, value] of Object.entries({
      CODEAPI_JWT_ENABLED: previous.jwt,
      CODEAPI_JWT_PRIVATE_KEY: previous.key,
      CODE_SETUP_TEST_ADMIN: previous.token,
    })) {
      if (value == null) delete process.env[name];
      else process.env[name] = value;
    }
    await mongoose.disconnect();
    await mongo?.stop();
  });

  function app(
    options: { registrationUnavailable?: boolean; sweeps?: boolean; publicURL?: string } = {},
  ) {
    const lifetime = new AbortController();
    lifetimes.push(lifetime);
    if (options.sweeps === false) lifetime.abort();
    const backend = createBrowserSetupBackend(mongoose);
    if (options.registrationUnavailable)
      backend.ensureRegistration = async () => {
        throw new Error('Index enforcement unavailable');
      };
    const app = express();
    app.set('trust proxy', 1);
    app.use(express.json());
    app.use(
      '/api/code-environments/setup',
      createCodeSetupRouter({
        backend,
        signal: lifetime.signal,
        publicURL: options.publicURL,
        getAppConfig: async (options) => {
          if (options.refresh) refreshCount++;
          return base;
        },
        registry: () => createCodeEnvironmentRegistry(mongoose),
        requireJwtAuth: (req, res, next) => {
          if (req.headers.authorization !== 'Bearer browser-session') {
            res.status(401).json({ code: 'AUTH_REQUIRED' });
            return;
          }
          Object.assign(req, { user: { id: owner } });
          next();
        },
        checkBan: (_req, _res, next) => next(),
        requireSameOrigin: createSameOriginGuard({ trustedOrigins: [instance] }),
        banStore: { get: async () => undefined },
      }),
    );
    return app;
  }

  test('real CLI-shaped start and signed completion pass through explicit browser approval only', async () => {
    const first = app();
    const second = app();
    const input = setupRequest();
    const capabilities = await request(first).get('/api/code-environments/setup/capabilities');
    expect(capabilities.status).toBe(200);
    expect(capabilities.body).toEqual({ browserEnrollmentVersion: 1 });
    const initial = await request(first)
      .post('/api/code-environments/setup/start')
      .send(body(input));
    expect(initial.status).toBe(200);
    expect(initial.body.status).toBe('pending');
    expect(initial.body.verificationUrl).toBe(`${instance}/code/setup/${input.attemptId}`);
    const path = `/api/code-environments/setup/${input.attemptId}`;
    expect((await request(first).get(path)).status).toBe(401);
    const inspect = await request(first).get(path).set('Authorization', 'Bearer browser-session');
    expect(inspect.status).toBe(200);
    expect(inspect.body.status).toBe('pending');
    expect(approval).toBeUndefined();
    const crossOrigin = await request(first)
      .post(`${path}/approve`)
      .set('Authorization', 'Bearer browser-session')
      .set('Origin', 'https://attacker.example')
      .send({ controlPlaneId: 'code-api' });
    expect(crossOrigin.status).toBe(403);
    expect(approval).toBeUndefined();
    const approved = await request(first)
      .post(`${path}/approve`)
      .set('Authorization', 'Bearer browser-session')
      .set('Origin', 'https://chat.example.test')
      .send({ controlPlaneId: 'code-api' });
    expect(approved.status).toBe(200);
    expect(approved.body.status).toBe('approved');
    expect(JSON.stringify(approved.body)).not.toMatch(
      /server-only-administrator|credential|binding|codeApiUrl/,
    );
    const redemptionSignature = signBrowserEnrollmentRedemption(privateKey, approval!);
    const response = await completeLikeCli(second, input, redemptionSignature);
    expect(response.status).toBe(200);
    expect(response.body.status).toBe('completed');
    expect(response.body.credential.workerId).toBe(approval!.workerId);
    expect((await complete(first, input, redemptionSignature)).body.credential).toEqual(
      response.body.credential,
    );
  });

  test('a first signed completion that meets a held reconcile lease is busy until the CLI resumes', async () => {
    const server = app({ sweeps: false });
    const input = setupRequest();
    expect(
      (await request(server).post('/api/code-environments/setup/start').send(body(input))).status,
    ).toBe(200);
    expect(
      (
        await request(server)
          .post(`/api/code-environments/setup/${input.attemptId}/approve`)
          .set('Authorization', 'Bearer browser-session')
          .set('Origin', 'https://chat.example.test')
          .send({ controlPlaneId: 'code-api' })
      ).body.status,
    ).toBe('approved');
    const sweep = createBrowserSetupBackend(mongoose).createStore();
    const approved = (await sweep.get(input.attemptId))!;
    expect(approved.status).toBe('approved');
    const held = await sweep.claim({
      attemptId: approved.attemptId,
      requestHash: approved.requestHash,
      revision: approved.revision,
      leaseId: 'background-sweep',
      now: Date.now(),
      leaseMs: 120_000,
    });
    expect(held).not.toBeNull();
    const redemptionSignature = signBrowserEnrollmentRedemption(privateKey, approval!);
    const first = await complete(server, input, redemptionSignature);
    expect(first.status).toBe(409);
    expect(first.body).toEqual({ code: 'SETUP_BUSY' });
    expect(completed).toBe(false);
    const during = await sweep.get(input.attemptId);
    expect(during?.status).toBe('approved');
    expect(during?.leaseId).toBe('background-sweep');
    expect(
      await sweep.release({
        attemptId: held!.attemptId,
        requestHash: held!.requestHash,
        revision: held!.revision,
        leaseId: 'background-sweep',
      }),
    ).not.toBeNull();
    const resumed = await resume(server, input, redemptionSignature);
    expect(resumed.status).toBe(200);
    expect(resumed.body.status).toBe('completed');
    expect(resumed.body.credential.workerId).toBe(approval!.workerId);
    expect(completed).toBe(true);
    expect((await sweep.get(input.attemptId))?.leaseId).toBeUndefined();
  });

  test('signed completion replay returns the enrollment credential while a sweep holds the lease', async () => {
    const first = app();
    const second = app();
    const input = setupRequest();
    expect(
      (await request(first).post('/api/code-environments/setup/start').send(body(input))).status,
    ).toBe(200);
    const path = `/api/code-environments/setup/${input.attemptId}`;
    expect(
      (
        await request(first)
          .post(`${path}/approve`)
          .set('Authorization', 'Bearer browser-session')
          .set('Origin', 'https://chat.example.test')
          .send({ controlPlaneId: 'code-api' })
      ).body.status,
    ).toBe('approved');
    const redemptionSignature = signBrowserEnrollmentRedemption(privateKey, approval!);
    const completed = await request(second)
      .post('/api/code-environments/setup/complete')
      .send({ ...body(input, 'setup.complete'), redemptionSignature });
    expect(completed.body.status).toBe('completed');
    const sweep = createBrowserSetupBackend(mongoose).createStore();
    const settled = (await sweep.get(input.attemptId))!;
    expect(
      await sweep.claim({
        attemptId: settled.attemptId,
        requestHash: settled.requestHash,
        revision: settled.revision,
        leaseId: 'background-sweep',
        now: Date.now(),
        leaseMs: 120_000,
      }),
    ).not.toBeNull();
    const replay = await request(first)
      .post('/api/code-environments/setup/complete')
      .send({ ...body(input, 'setup.complete'), redemptionSignature });
    expect(replay.status).toBe(200);
    expect(replay.body.status).toBe('completed');
    expect(replay.body.credential).toEqual(completed.body.credential);
    const forged = await request(first)
      .post('/api/code-environments/setup/complete')
      .send({
        ...body(input, 'setup.complete'),
        redemptionSignature: signBrowserEnrollmentRedemption(otherPrivateKey, approval!),
      });
    expect(forged.status).toBe(401);
    expect(forged.body.credential).toBeUndefined();
    expect((await sweep.get(input.attemptId))?.leaseId).toBe('background-sweep');
  });

  test.each([
    'operation',
    'audience',
    'attempt',
    'hash',
    'signature',
    'stale',
    'future',
    'nonce',
  ] as const)('rejects a %s mismatch without durable allocation', async (kind) => {
    const server = app();
    const input = setupRequest();
    let value = body(input);
    if (kind === 'operation') value = body(input, 'setup.poll');
    if (kind === 'audience') value = body({ ...input, instance: 'https://other.example.test' });
    if (kind === 'attempt')
      value = body(input, 'setup.start', { attemptId: randomBytes(32).toString('base64url') });
    if (kind === 'hash') value = body(input, 'setup.start', { requestHash: 'f'.repeat(64) });
    if (kind === 'signature') value = body(input, 'setup.start', {}, otherPrivateKey);
    if (kind === 'stale')
      value = body(input, 'setup.start', {
        timestamp: new Date(Date.now() - 61_000).toISOString(),
      });
    if (kind === 'future')
      value = body(input, 'setup.start', {
        timestamp: new Date(Date.now() + 61_000).toISOString(),
      });
    if (kind === 'nonce') value.proof.nonce = 'malformed';
    const response = await request(server).post('/api/code-environments/setup/start').send(value);
    expect([400, 401]).toContain(response.status);
    expect(await mongoose.connection.collection('browser_setup_sessions').countDocuments()).toBe(0);
  });

  test('replay is shared across replicas, identical starts resume, and immutable changes conflict', async () => {
    const first = app();
    const second = app();
    const input = setupRequest();
    const signed = body(input);
    const response = await request(first).post('/api/code-environments/setup/start').send(signed);
    expect(response.status).toBe(200);
    expect(
      (await request(second).post('/api/code-environments/setup/start').send(signed)).status,
    ).toBe(409);
    const resumed = await request(second)
      .post('/api/code-environments/setup/start')
      .send(body(input));
    expect(resumed.body).toEqual(response.body);
    expect(
      (
        await request(second)
          .post('/api/code-environments/setup/start')
          .send(body({ ...input, machineName: 'Changed' }))
      ).status,
    ).toBe(409);
    expect(await mongoose.connection.collection('browser_setup_sessions').countDocuments()).toBe(1);
  });

  test('capability fails closed for policy withdrawal, absent credentials, and unsupported Code API', async () => {
    const server = app();
    support = false;
    expect((await request(server).get('/api/code-environments/setup/capabilities')).status).toBe(
      503,
    );
    support = true;
    delete process.env.CODE_SETUP_TEST_ADMIN;
    expect((await request(server).get('/api/code-environments/setup/capabilities')).status).toBe(
      503,
    );
    process.env.CODE_SETUP_TEST_ADMIN = 'server-only-administrator';
    base.endpoints!.agents!.statefulCodeSessions!.principalWorkers!.enabled = false;
    expect((await request(server).get('/api/code-environments/setup/capabilities')).status).toBe(
      503,
    );
  });

  test('is on without a block, at the public address, only where computers may connect', async () => {
    const path = '/api/code-environments/setup/capabilities';
    const workers = base.endpoints!.agents!.statefulCodeSessions!.principalWorkers!;
    delete workers.browserSetup;
    const server = app({ publicURL: `${instance}/` });
    expect((await request(server).get(path)).status).toBe(200);
    const started = await request(server)
      .post('/api/code-environments/setup/start')
      .set('Host', 'elsewhere.example.test')
      .send(body(setupRequest()));
    expect(started.status).toBe(200);
    expect(started.body.verificationUrl).toMatch(`${instance}/code/setup/`);

    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    const addressless = app();
    for (let count = 0; count < 2; count++)
      expect((await request(addressless).get(path)).status).toBe(503);
    expect(warn.mock.calls.filter(([line]) => String(line).includes('DOMAIN_CLIENT'))).toHaveLength(
      1,
    );
    warn.mockRestore();

    base.endpoints!.agents!.statefulCodeSessions!.environments![0].pairing!.allowPrincipalWorkers = false;
    expect((await request(server).get(path)).status).toBe(503);
    const refused = await request(server)
      .post('/api/code-environments/setup/start')
      .send(body(setupRequest()));
    expect(refused.status).toBe(503);
    base.endpoints!.agents!.statefulCodeSessions!.environments = [];
    const reads = refreshCount;
    expect((await request(server).get(path)).status).toBe(503);
    expect(refreshCount).toBe(reads);
  });

  test.each([{ enabled: false }, { maxPerUser: 0 }])(
    'without a block, a completed setup can be repeated after %j, and no new one starts',
    async (withdrawal) => {
      const workers = base.endpoints!.agents!.statefulCodeSessions!.principalWorkers!;
      delete workers.browserSetup;
      const server = app({ sweeps: false, publicURL: instance });
      const input = setupRequest();
      const start = () =>
        request(server).post('/api/code-environments/setup/start').send(body(setupRequest()));
      expect(
        (await request(server).post('/api/code-environments/setup/start').send(body(input))).status,
      ).toBe(200);
      await request(server)
        .post(`/api/code-environments/setup/${input.attemptId}/approve`)
        .set('Authorization', 'Bearer browser-session')
        .set('Origin', 'https://chat.example.test')
        .send({ controlPlaneId: 'code-api' });
      const redemptionSignature = signBrowserEnrollmentRedemption(privateKey, approval!);
      const first = await completeLikeCli(server, input, redemptionSignature);
      expect(first.body.status).toBe('completed');

      Object.assign(workers, withdrawal);
      const again = await complete(server, input, redemptionSignature);
      expect(again.status).toBe(200);
      expect(again.body.credential).toEqual(first.body.credential);
      expect((await start()).status).toBe(503);
    },
  );

  test('rate-limited and invalid machine requests never trigger a forced configuration reload', async () => {
    const server = app();
    const settings = base.endpoints!.agents!.statefulCodeSessions!.principalWorkers!.browserSetup!;
    settings.requestsPerMinute = 2;
    settings.requestsPerIpMinute = 2;
    expect(
      (await request(server).post('/api/code-environments/setup/start').send({ invalid: true }))
        .status,
    ).toBe(400);
    expect(refreshCount).toBe(0);
    expect((await request(server).get('/api/code-environments/setup/capabilities')).status).toBe(
      200,
    );
    const admitted = refreshCount;
    expect((await request(server).get('/api/code-environments/setup/capabilities')).status).toBe(
      429,
    );
    expect(refreshCount).toBe(admitted);
  });

  test('deployment policy accepts explicit refresh option and suppresses reload on sweeps', async () => {
    refreshCount = 0;
    const policy = createSetupPolicy({
      getAppConfig: async (options) => {
        if (options.refresh) refreshCount++;
        return base;
      },
      getUser: async () => null,
      userIsBanned: async () => false,
      principalAuthEnabled: () => true,
      principalAuthReady: () => undefined,
    });
    const deployed = await policy.deployment({ refresh: false });
    expect(deployed.config.instance).toBe(
      base.endpoints!.agents!.statefulCodeSessions!.principalWorkers!.browserSetup!.instance,
    );
    expect(refreshCount).toBe(0);
    await policy.deployment();
    expect(refreshCount).toBe(1);
  });

  function watchSweeps(targetCount: number) {
    const calls: Array<{ baseOnly?: boolean; failClosed?: boolean; refresh?: boolean }> = [];
    const realBackend = createBrowserSetupBackend(mongoose);
    let sweeps = 0;
    let done!: () => void;
    const finished = new Promise<void>((resolve) => {
      done = resolve;
    });
    const lifetime = new AbortController();
    lifetimes.push(lifetime);
    createCodeSetupRouter({
      backend: {
        ...realBackend,
        createStore: () => {
          const store = realBackend.createStore();
          return {
            ...store,
            listReconcile: async (limit, now) => {
              const result = await store.listReconcile(limit, now);
              sweeps++;
              if (sweeps >= targetCount) done();
              return result;
            },
          };
        },
      },
      signal: lifetime.signal,
      getAppConfig: async (options) => {
        calls.push(options);
        if (options.refresh) refreshCount++;
        return base;
      },
      registry: () => createCodeEnvironmentRegistry(mongoose),
      requireJwtAuth: (_req, _res, next) => next(),
      checkBan: (_req, _res, next) => next(),
      requireSameOrigin: createSameOriginGuard({ trustedOrigins: [instance] }),
      banStore: { get: async () => undefined },
    });
    return { calls, finished, stop: () => lifetime.abort() };
  }

  test('background reconcile sweep reads cached base config without forcing a reload when browserSetup is absent', async () => {
    delete base.endpoints!.agents!.statefulCodeSessions;
    const sweep = watchSweeps(1);
    await sweep.finished;
    sweep.stop();
    expect(sweep.calls).toHaveLength(1);
    expect(sweep.calls[0]).toEqual({ baseOnly: true, failClosed: true, refresh: false });
    expect(refreshCount).toBe(0);
  });

  test('background reconcile sweep honors reconcileIntervalMs after capability withdrawal without forcing a reload', async () => {
    const settings = base.endpoints!.agents!.statefulCodeSessions!.principalWorkers!.browserSetup!;
    settings.enabled = false;
    settings.reconcileIntervalMs = 1_000;
    const startedAt = Date.now();
    const sweep = watchSweeps(2);
    await sweep.finished;
    sweep.stop();
    expect(Date.now() - startedAt).toBeLessThan(8_000);
    expect(sweep.calls.length).toBeGreaterThanOrEqual(2);
    expect(sweep.calls.every((options) => options.refresh === false)).toBe(true);
    expect(refreshCount).toBe(0);
  }, 10_000);

  test('capabilities fail closed when the required unique registration indexes cannot be enforced', async () => {
    const response = await request(app({ registrationUnavailable: true })).get(
      '/api/code-environments/setup/capabilities',
    );
    expect(response.status).toBe(503);
    expect(response.body.browserEnrollmentVersion).toBeUndefined();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  test('bounded anonymous allocation cannot grow by changing attempt IDs or forwarded IPs', async () => {
    const server = app();
    for (let i = 0; i < 2; i++)
      expect(
        (
          await request(server)
            .post('/api/code-environments/setup/start')
            .set('X-Forwarded-For', `198.51.100.${i + 1}`)
            .send(body(setupRequest()))
        ).status,
      ).toBe(200);
    expect(
      (
        await request(server)
          .post('/api/code-environments/setup/start')
          .set('X-Forwarded-For', '198.51.100.200')
          .send(body(setupRequest()))
      ).status,
    ).toBe(429);
    expect(await mongoose.connection.collection('browser_setup_sessions').countDocuments()).toBe(2);
  });
});
