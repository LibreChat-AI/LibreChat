import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  isPublicRun,
  channelPreviewConfigSchema,
  DEFAULT_CHANNEL_GATEWAY_POLICY,
} from 'librechat-data-provider';
import type {
  ChannelDeliveryPlan,
  ChannelDeliveryReceipt,
  ChannelRunActivity,
  ChannelRunPrivacy,
  ChannelRunRefusal,
  ChannelRunView,
} from 'librechat-data-provider';
import type { ChannelBundle, Lease, Logger, ResponseGrant, ResponsePreparation } from './types';
import { ChannelWorker, deriveThreadTitle, liveStatusText, progressText } from './worker';
import { POST_ACTION, PRIVATE_TEXTS } from './private';
import { ChannelClient } from './client';
import { makeSlackPlan } from './render';
import { loadConfig } from './config';
import { SlackClient } from './slack';
import { Previews } from './preview';

const json = (body: object, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
const slackOK = (body: object = {}) => json({ ok: true, ...body });

interface MutationBody {
  owner?: string;
  refused?: ChannelRunRefusal;
  fence?: Lease['fence'];
  responseId?: string;
  revision?: number;
  rendererVersion?: string;
  text?: string;
  plan?: ChannelDeliveryPlan;
  operationId?: string;
  attempts?: number;
  upload?: ChannelDeliveryReceipt['upload'];
  receipt?: ChannelDeliveryReceipt;
  delivered?: boolean;
}

/** What the API refuses for a private run before its person posted it. */
const PUBLIC_STEP =
  /\/(progress\/plan|progress\/begin|preview\/begin|delivery\/begin|delivery\/checkpoint|artifacts\/.*|commit)$/;

function fixture() {
  const config = loadConfig({
    CHANNEL_SERVICE_TOKEN: 'service-token',
    CHANNEL_ID: 'channel-1',
    CHANNEL_TENANT_ID: 'tenant-1',
    LIBRECHAT_INTERNAL_URL: 'http://backend.example',
    SLACK_API_BASE_URL: 'http://127.0.0.1:8080/api/',
    API_CALL_TIMEOUT_MS: '2000',
    AGENT_INVOKE_TIMEOUT_MS: '2000',
  });
  const bundle: ChannelBundle = {
    delivery: { maxDeliveryParts: 100 },
    gateway: {
      version: 1,
      ...DEFAULT_CHANNEL_GATEWAY_POLICY,
      nativeSessions: false,
      transport: 'socket_mode',
    },
    channel: {
      channelId: config.CHANNEL_ID,
      tenantId: config.CHANNEL_TENANT_ID,
      agentId: 'agent-1',
      createdBy: 'user-1',
      credentialMode: 'per_user',
      type: 'slack',
      status: 'active',
      revision: 'revision-1',
      slack: { teamId: 'T1', appId: 'A1', botUserId: 'BOT1' },
    },
    credentials: { botToken: 'bot-token' },
    agent: { id: 'agent-1', name: 'Test' },
  };
  const state: ChannelRunView = {
    runId: 'run-1',
    channelId: config.CHANNEL_ID,
    revision: 'revision-1',
    state: 'executing',
    sequence: 1,
    cancellationRequested: false,
    receipts: [],
    privacy: { private: false },
    admission: {
      actor: { teamId: 'T1', appId: 'A1', externalUserId: 'U1' },
      eventId: 'event-1',
      externalChannelId: 'C1',
      externalThreadKey: 'C1:123.456',
      externalMessageKey: 'C1:123.457',
      input: 'hello',
    },
  };
  const grant: ResponseGrant = {
    apiKey: 'sk-bound-test',
    requestKey: 'channel:run-1',
    responseId: 'resp_test',
    request: {
      model: bundle.agent.id,
      input: state.admission.input,
      background: true,
      store: true,
    },
  };
  const lease: Lease = {
    run: state,
    fence: { runId: state.runId, owner: 'worker-1', epoch: 1 },
    leaseExpiresAt: Date.now() + 60_000,
  };
  const requests: {
    path: string;
    body: MutationBody;
    authorization: string | null;
    key: string | null;
  }[] = [];
  const slackRequests: { method: string; body: URLSearchParams }[] = [];
  const artifactBytes = Buffer.from('test artifact');
  const controller = new AbortController();
  let claimCount = 0;
  const log: Logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const hooks: {
    advance?: () => void;
    renew?: () => Promise<Response>;
    response?: () => Promise<Response>;
    slack?: (
      method: string,
      body: URLSearchParams,
      signal?: AbortSignal | null,
    ) => Promise<Response>;
    prepare?: () => ResponsePreparation;
    checkpoint?: () => Promise<Response>;
    begin?: (body: MutationBody) => Response | undefined;
    commit?: () => Response | undefined;
    review?: () => object;
    claim?: () => Response;
    refuse?: (path: string) => boolean;
  } = {};
  const snapshot = () => structuredClone(state);
  const backend = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>(
    async (input, init) => {
      const path = new URL(String(input)).pathname;
      const body: MutationBody = init?.body ? JSON.parse(String(init.body)) : {};
      const headers = new Headers(init?.headers);
      requests.push({
        path,
        body,
        authorization: headers.get('authorization'),
        key: headers.get('idempotency-key'),
      });
      if (path.includes('/service/slack/')) return json(bundle);
      if (path.includes('/api/agents/v1/responses')) {
        if (hooks.response) return hooks.response();
        return json({
          id: grant.responseId ?? 'resp_test',
          object: 'response',
          model: bundle.agent.id,
          background: true,
          store: true,
          status: 'completed',
        });
      }
      if (path.endsWith('/claim')) {
        const refused = hooks.claim?.();
        if (refused) return refused;
        const open = state.privacy?.stopped && state.state !== 'delivered';
        if (claimCount++ && !open) return new Response(null, { status: 204 });
        lease.fence.owner = body.owner ?? '';
        return json({ ...lease, run: snapshot() });
      }
      if (path.endsWith('/renew')) {
        if (hooks.renew) return hooks.renew();
        return json({ fence: lease.fence, leaseExpiresAt: Date.now() + 90 });
      }
      if (path.endsWith('/yield')) {
        controller.abort();
        return new Response(null, { status: 204 });
      }
      const refused =
        (!isPublicRun(state) && PUBLIC_STEP.test(path)) ||
        (state.privacy?.stopped && /\d\/plan$/.test(path));
      if (refused || hooks.refuse?.(path)) return json({ error: 'private_run' }, 409);
      if (path.endsWith('/tell')) {
        const told = state.privacy?.private === true && !state.privacy.toldAt;
        if (told) state.privacy = { ...state.privacy!, toldAt: 1 };
        return json({ told });
      }
      if (path.endsWith('/review')) return json(hooks.review?.() ?? {});
      if (path.endsWith('/shown')) {
        state.state = 'delivered';
        return json(snapshot());
      }
      if (path.endsWith('/response/prepare')) return json(hooks.prepare?.() ?? grant);
      if (path.endsWith('/response/bind')) grant.responseId = body.responseId;
      else if (path.endsWith('/advance')) {
        if (hooks.advance) hooks.advance();
        else {
          state.state = 'delivering';
          state.snapshot = {
            status: 'completed',
            text: 'Final answer',
            responseId: grant.responseId,
            elapsedMs: 200,
          };
        }
      } else if (path.endsWith('/progress/plan')) {
        state.progress = {
          revision: body.revision ?? 0,
          rendererVersion: body.rendererVersion ?? '',
          text: body.text ?? '',
          outcome: 'planned',
          attempts: 0,
          externalMessageKey: state.progress?.externalMessageKey,
        };
      } else if (path.endsWith('/progress/begin')) {
        if (!state.progress) throw new Error('Missing progress fixture');
        state.progress.outcome = 'inflight';
        state.progress.attempts++;
      } else if (path.endsWith('/progress/settle')) {
        if (!state.progress || !body.receipt)
          throw new Error('Missing progress settlement fixture');
        state.progress = { ...state.progress, ...body.receipt };
      } else if (path.endsWith('/plan')) {
        state.plan = body.plan;
        state.receipts =
          body.plan?.parts.map((part) => ({
            operationId: part.operationId,
            outcome: 'planned',
            attempts: 0,
          })) ?? [];
      } else if (path.includes('/artifacts/')) {
        const artifact = state.snapshot?.artifacts?.[0];
        if (!artifact) throw new Error('Missing artifact fixture');
        return new Response(artifactBytes, {
          headers: {
            'Content-Type': 'application/octet-stream',
            'X-Artifact-Filename': encodeURIComponent(artifact.filename),
            'X-Artifact-SHA256': artifact.sha256,
            'X-Artifact-Media-Type': artifact.mediaType,
          },
        });
      } else if (path.endsWith('/delivery/begin')) {
        const intercepted = hooks.begin?.(body);
        if (intercepted) return intercepted;
        const receipt = state.receipts.find((item) => item.operationId === body.operationId);
        if (!receipt) throw new Error('Missing begin fixture');
        receipt.outcome = 'inflight';
        receipt.attempts++;
      } else if (path.endsWith('/delivery/checkpoint')) {
        const receipt = state.receipts.find((item) => item.operationId === body.operationId);
        if (!receipt) throw new Error('Missing checkpoint fixture');
        receipt.upload = body.upload;
        if (hooks.checkpoint) return hooks.checkpoint();
      } else if (path.endsWith('/delivery/settle')) {
        const receipt = state.receipts.find(
          (item) => item.operationId === body.receipt?.operationId,
        );
        if (!receipt || !body.receipt) throw new Error('Missing settle fixture');
        Object.assign(receipt, body.receipt);
      } else if (path.endsWith('/commit')) {
        const intercepted = hooks.commit?.();
        if (intercepted) return intercepted;
        state.state = state.plan?.parts.some(
          (part) =>
            part.required &&
            state.receipts.some(
              (receipt) =>
                receipt.operationId === part.operationId && receipt.outcome === 'permanent_failure',
            ),
        )
          ? 'failed'
          : 'delivered';
      } else if (path.endsWith('/preview/begin')) {
        if (!state.preview || state.preview.outcome === 'retryable')
          state.preview = {
            rendererVersion: 'slack-preview-v1',
            outcome: 'inflight',
            attempts: (state.preview?.attempts ?? 0) + 1,
          };
      } else if (path.endsWith('/preview/settle')) {
        if (!state.preview || !body.receipt) throw new Error('Missing preview settlement fixture');
        const { outcome, attempts, externalMessageKey, retryAt, errorCode } = body.receipt;
        state.preview = {
          rendererVersion: state.preview.rendererVersion,
          outcome,
          attempts,
          ...(externalMessageKey ? { externalMessageKey } : {}),
          ...(retryAt != null ? { retryAt } : {}),
          ...(errorCode ? { errorCode } : {}),
        };
      } else if (path.endsWith('/cancel')) {
        state.cancellationRequested = true;
        return json({ cancellationRequested: true });
      } else throw new Error('Unexpected backend fixture path');
      return json(snapshot());
    },
  );
  let streamMode: string | undefined;
  const slackTransport = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>(
    async (input, init) => {
      const method = new URL(String(input)).pathname.split('/').at(-1) ?? '';
      const body = new URLSearchParams(String(init?.body));
      slackRequests.push({ method, body });
      if (method.endsWith('Stream')) {
        const modes = ['chunks', 'markdown_text'].filter((key) => body.has(key));
        if (method === 'chat.startStream') streamMode = modes[0];
        if (modes.some((mode) => mode !== streamMode))
          return json({ ok: false, error: 'streaming_mode_mismatch' });
      }
      if (hooks.slack) return hooks.slack(method, body, init?.signal);
      if (method === 'files.getUploadURLExternal')
        return slackOK({ file_id: 'F1', upload_url: 'http://127.0.0.1:8080/upload' });
      if (method === 'upload') return new Response('ok');
      if (method === 'files.completeUploadExternal') return slackOK({ files: [{ id: 'F1' }] });
      if (method === 'agents.sessions.setStatus') return slackOK();
      return slackOK({
        channel: 'C1',
        ts:
          method === 'chat.update'
            ? body.get('ts')
            : `123.${789 + slackRequests.filter((request) => request.method === 'chat.postMessage').length}`,
      });
    },
  );
  const client = new ChannelClient(config, backend);
  const slack = new SlackClient(config, log, slackTransport);
  const worker = new ChannelWorker(config, client, slack, log);
  const savedPlan = (artifacts = false, text = 'Saved final answer') => {
    state.state = 'delivering';
    state.snapshot = {
      status: 'completed',
      text,
      responseId: grant.responseId,
      elapsedMs: 200,
    };
    if (artifacts)
      state.snapshot.artifacts = [
        {
          artifactId: 'artifact-1',
          filename: 'report.txt',
          bytes: artifactBytes.length,
          mediaType: 'text/plain',
          sha256: createHash('sha256').update(artifactBytes).digest('hex'),
        },
      ];
    state.plan = makeSlackPlan(state, true);
    state.receipts = state.plan.parts.map((part) => ({
      operationId: part.operationId,
      outcome: 'planned',
      attempts: 0,
    }));
  };
  const savedProgress = (key = 'C1:123.700') => {
    state.progress = {
      revision: 1,
      rendererVersion: 'slack-progress-v1',
      text: 'Completed.',
      outcome: 'confirmed',
      attempts: 1,
      externalMessageKey: key,
    };
  };
  const execute = () => worker.process({ ...lease, run: snapshot() }, controller.signal);
  const paths = () => requests.map((request) => request.path);
  return {
    config,
    bundle,
    state,
    grant,
    lease,
    requests,
    slackRequests,
    artifactBytes,
    controller,
    log,
    hooks,
    backend,
    slackTransport,
    worker,
    savedPlan,
    savedProgress,
    execute,
    paths,
  };
}

describe('durable Channels worker', () => {
  test('a reduced server delivery budget reaches the persisted plan and completes without optional uploads', async () => {
    const f = fixture();
    f.bundle.delivery = { maxDeliveryParts: 1 };
    f.hooks.advance = () => {
      f.state.state = 'delivering';
      f.state.snapshot = {
        status: 'completed',
        text: 'Final answer',
        responseId: 'resp_test',
        elapsedMs: 200,
        artifacts: [
          {
            artifactId: 'file-1',
            filename: 'report.txt',
            mediaType: 'text/plain',
            bytes: 1,
            sha256: 'a'.repeat(64),
          },
        ],
      };
    };
    await f.execute();
    expect(f.state.plan?.parts).toHaveLength(1);
    expect(f.state.plan?.parts[0].text).toContain('Final answer');
    expect(f.state.plan?.parts[0].text).toContain('omitted');
    expect(f.slackRequests.some((request) => request.method.startsWith('files.'))).toBe(false);
    expect(f.state.state).toBe('delivered');
  });

  test.each([false, true])(
    'uses the current server lifecycle-reaction policy (%s)',
    async (enabled) => {
      const f = fixture();
      f.bundle.gateway.lifecycleReactions = enabled;
      await f.execute();
      const reactions = f.slackRequests.filter((request) =>
        request.method.startsWith('reactions.'),
      );
      expect(reactions.map((request) => [request.method, request.body.get('name')])).toEqual(
        enabled
          ? [
              ['reactions.add', 'eyes'],
              ['reactions.add', 'hourglass_flowing_sand'],
              ['reactions.remove', 'hourglass_flowing_sand'],
              ['reactions.add', 'white_check_mark'],
            ]
          : [],
      );
      expect(f.state.state).toBe('delivered');
    },
  );

  test('executes only through a bound Responses grant and persists progress before writes', async () => {
    const f = fixture();
    delete f.grant.responseId;
    await f.execute();
    const responseRequests = f.requests.filter((request) =>
      request.path.startsWith('/api/agents/v1/responses'),
    );
    expect(responseRequests.map((request) => request.authorization)).toEqual([
      'Bearer sk-bound-test',
      'Bearer sk-bound-test',
    ]);
    expect(responseRequests[0].key).toBe('channel:run-1');
    expect(responseRequests[0].body).toMatchObject({
      model: 'agent-1',
      input: 'hello',
      background: true,
      store: true,
      stream: false,
    });
    expect(f.paths().some((path) => path.endsWith('/response/bind'))).toBe(true);
    const writes = f.slackRequests.filter((request) =>
      ['chat.postMessage', 'chat.update'].includes(request.method),
    );
    expect(writes.map((request) => request.method)).toEqual([
      'chat.postMessage',
      'chat.update',
      'chat.postMessage',
    ]);
    expect(writes[0].body.get('text')).toBe(':hourglass_flowing_sand: Working…');
    expect(writes[1].body.get('text')).toBe(':white_check_mark: Completed.');
    expect(f.paths().filter((path) => path.endsWith('/progress/begin'))).toHaveLength(2);
    expect(f.paths().filter((path) => path.endsWith('/progress/settle'))).toHaveLength(2);
    expect(f.state.state).toBe('delivered');
  });

  test('removes successful progress only after answer receipts settle and before commit', async () => {
    const f = fixture();
    f.hooks.slack = async (method, body) => {
      if (method === 'chat.delete') {
        expect(
          f.state.receipts
            .filter((receipt) => receipt.operationId.includes(':reply:'))
            .every((receipt) => receipt.outcome === 'confirmed'),
        ).toBe(true);
        expect(f.paths().some((path) => path.endsWith('/commit'))).toBe(false);
        expect(body.get('channel')).toBe('C1');
        expect(body.get('ts')).toBe('123.700');
      }
      return slackOK({ channel: 'C1', ts: method === 'chat.update' ? body.get('ts') : '123.789' });
    };
    f.savedPlan();
    f.savedProgress();
    await f.execute();
    expect(f.slackRequests.map((request) => request.method)).toEqual([
      'chat.postMessage',
      'chat.delete',
    ]);
    expect(f.state.state).toBe('delivered');
  });

  const deletes = (f: ReturnType<typeof fixture>) =>
    f.slackRequests.filter((request) => request.method === 'chat.delete');

  const ended = (status: 'failed' | 'cancelled') => {
    const f = fixture();
    f.savedProgress();
    f.hooks.advance = () => {
      f.state.state = 'delivering';
      f.state.snapshot = { status, text: '', responseId: 'resp_test', elapsedMs: 10 };
    };
    return f;
  };
  const endings = [
    ['stopped before any text', 'cancelled', 'This request was cancelled.'],
    ['failed', 'failed', 'Something went wrong while generating a reply.'],
  ] as const;

  test.each(endings)(
    'a run that %s loses its status only after a reply that says so',
    async (_name, status, reply) => {
      const f = ended(status);
      f.hooks.slack = async (method, body) =>
        slackOK({ channel: 'C1', ts: method === 'chat.update' ? body.get('ts') : '123.789' });
      await f.execute();
      const sent = f.slackRequests.filter(({ method }) => method !== 'chat.update');
      expect(sent.map(({ method }) => method)).toEqual(['chat.postMessage', 'chat.delete']);
      expect(sent[0].body.get('text')).toContain(reply);
      expect(sent[1].body.get('ts')).toBe('123.700');
      expect(f.state.state).toBe('delivered');
    },
  );

  test.each(endings)(
    'a run that %s keeps its status when Slack refuses the reply',
    async (_name, status) => {
      const f = ended(status);
      f.hooks.slack = async (method, body) =>
        method === 'chat.postMessage'
          ? json({ ok: false, error: 'channel_not_found' })
          : slackOK({ channel: 'C1', ts: body.get('ts') });
      await f.execute();
      expect(deletes(f)).toHaveLength(0);
      expect(f.state.progress?.text).toContain(status === 'failed' ? 'Failed.' : 'Cancelled.');
      expect(f.state.state).toBe('failed');
    },
  );

  test('a failed run and its retry leave two replies in the thread and no status message', async () => {
    const thread = new Map<string, string>();
    const actions = (blocks: string) => blocks.match(/channel_run_\w+/g) ?? [];
    const play = async (f: ReturnType<typeof fixture>) => {
      f.hooks.slack = async (method, body) => {
        const ts = body.get('ts') ?? `123.${800 + thread.size + f.slackRequests.length}`;
        if (method === 'chat.delete') thread.delete(ts);
        else thread.set(ts, `${body.get('text')} ${actions(body.get('blocks') ?? '')}`);
        return slackOK({ channel: 'C1', ts });
      };
      await f.execute();
    };
    const failed = fixture();
    failed.hooks.advance = () => {
      failed.state.state = 'delivering';
      failed.state.snapshot = {
        status: 'failed',
        text: '',
        responseId: 'resp_test',
        elapsedMs: 10,
        retryable: true,
      };
    };
    await play(failed);
    const [reply] = thread.values();
    expect(thread.size).toBe(1);
    expect(reply).toBe(
      'Something went wrong while generating a reply. Please try again. (code run-1) channel_run_retry',
    );
    await play(fixture());
    expect([...thread.values()]).toEqual([reply, expect.stringContaining('Final answer')]);
  });

  test('only the delete that was cut off is tried again, after the run is closed', async () => {
    const f = fixture();
    f.savedPlan();
    f.savedProgress();
    f.state.preview = {
      rendererVersion: 'slack-preview-v1',
      outcome: 'confirmed',
      attempts: 1,
      externalMessageKey: 'C1:123.600',
    };
    const tries: [string | null, boolean][] = [];
    f.hooks.slack = async (method, body) => {
      if (method !== 'chat.delete') return slackOK({ channel: 'C1', ts: '123.789' });
      const closed = f.state.state === 'delivered';
      tries.push([body.get('ts'), closed]);
      return body.get('ts') === '123.700' && !closed
        ? json({ ok: false, error: 'internal_error' }, 500)
        : slackOK();
    };
    await f.execute();
    expect(tries).toEqual([
      ['123.600', false],
      ['123.700', false],
      ['123.700', false],
      ['123.700', false],
      ['123.700', true],
    ]);
    expect(f.log.warn).not.toHaveBeenCalledWith(expect.stringMatching(/^optional_/));
  });

  test('one time limit ends the second try, however many deletes hang', async () => {
    const f = fixture();
    f.savedPlan();
    f.savedProgress();
    f.state.preview = {
      rendererVersion: 'slack-preview-v1',
      outcome: 'confirmed',
      attempts: 1,
      externalMessageKey: 'C1:123.600',
    };
    // After the commit only the first limit fires, so a limit per delete would leave one hanging.
    let second = false;
    const limits = jest.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
      const limit = new AbortController();
      const closed = f.state.state === 'delivered';
      const fires = !closed || !second;
      second ||= closed;
      if (fires) setTimeout(() => limit.abort(new DOMException('too slow', 'TimeoutError')), 20);
      return limit.signal;
    });
    f.hooks.slack = (method, _body, signal) =>
      method === 'chat.delete'
        ? new Promise((_resolve, reject) => {
            if (signal?.aborted) reject(signal.reason);
            signal?.addEventListener('abort', () => reject(signal.reason));
          })
        : Promise.resolve(slackOK({ channel: 'C1', ts: '123.789' }));
    await f.execute().finally(() => limits.mockRestore());
    expect(second).toBe(true);
    expect(f.state.state).toBe('delivered');
    expect(f.log.warn).toHaveBeenCalledWith('optional_preview_cleanup_unavailable');
    expect(f.log.warn).toHaveBeenCalledWith('optional_progress_cleanup_unavailable');
  });

  test.each(['network', 'permanent'] as const)(
    'cleanup failure (%s) does not fail or replay the answer',
    async (failure) => {
      const f = fixture();
      f.savedPlan();
      f.savedProgress();
      f.hooks.slack = async (method) => {
        if (method === 'chat.delete') {
          if (failure === 'network') throw new Error('connection lost');
          return json({ ok: false, error: 'cant_delete_message' });
        }
        return slackOK({ channel: 'C1', ts: '123.789' });
      };
      await f.execute();
      expect(f.state.state).toBe('delivered');
      expect(f.log.warn).toHaveBeenCalledWith('optional_progress_cleanup_unavailable');
      expect(
        f.slackRequests.filter((request) => request.method === 'chat.postMessage'),
      ).toHaveLength(1);
      expect(f.slackRequests.filter((request) => request.method === 'chat.delete')).toHaveLength(
        failure === 'network' ? 6 : 1,
      );
    },
  );

  test('recovery cleans known progress without replaying confirmed answer delivery', async () => {
    const f = fixture();
    f.savedPlan();
    f.savedProgress();
    f.state.receipts.forEach((receipt) =>
      Object.assign(receipt, { outcome: 'confirmed', externalMessageKey: 'C1:123.789' }),
    );
    await f.execute();
    expect(f.slackRequests.map((request) => request.method)).toEqual(['chat.delete']);
    expect(f.state.state).toBe('delivered');
  });

  test('a failed commit retries cleanup without posting the answer again', async () => {
    const f = fixture();
    f.savedPlan();
    f.savedProgress();
    let commits = 0;
    f.hooks.commit = () => (commits++ === 0 ? json({ error: 'unavailable' }, 503) : undefined);
    await expect(f.execute()).rejects.toThrow();
    await f.execute();
    expect(f.slackRequests.filter((request) => request.method === 'chat.postMessage')).toHaveLength(
      1,
    );
    expect(f.slackRequests.filter((request) => request.method === 'chat.delete')).toHaveLength(2);
    expect(f.state.state).toBe('delivered');
  });

  test('does not commit after the lease signal is aborted during cleanup', async () => {
    const f = fixture();
    f.savedPlan();
    f.savedProgress();
    f.hooks.slack = async (method) => {
      if (method === 'chat.delete') f.controller.abort();
      return slackOK({ channel: 'C1', ts: '123.789' });
    };
    await expect(f.execute()).rejects.toThrow('Durable lease lost');
    expect(f.paths().some((path) => path.endsWith('/commit'))).toBe(false);
    expect(
      f.state.receipts
        .filter((receipt) => receipt.operationId.includes(':reply:'))
        .every((receipt) => receipt.outcome === 'confirmed'),
    ).toBe(true);
  });

  test.each(['C2:123.700', 'C1:123.789'])(
    'does not delete an invalid or answer address: %s',
    async (key) => {
      const f = fixture();
      f.savedPlan();
      f.savedProgress(key);
      f.hooks.slack = async () => slackOK({ channel: 'C1', ts: '123.789' });
      await f.execute();
      expect(f.slackRequests.some((request) => request.method === 'chat.delete')).toBe(false);
      expect(f.log.warn).toHaveBeenCalledWith('optional_progress_cleanup_unavailable');
      expect(f.state.state).toBe('delivered');
    },
  );

  test('retains progress when required answer delivery is uncertain', async () => {
    const f = fixture();
    f.savedPlan();
    f.savedProgress();
    f.hooks.slack = async () => {
      throw new Error('connection lost');
    };
    await expect(f.execute()).rejects.toThrow('Delivery not confirmed');
    expect(f.slackRequests.some((request) => request.method === 'chat.delete')).toBe(false);
    expect(f.paths().some((path) => path.endsWith('/commit'))).toBe(false);
  });

  test.each([true, false])(
    'says in the thread that a reply was not delivered (native %s)',
    async (native) => {
      const f = fixture();
      f.bundle.gateway.nativeSessions = native;
      f.savedPlan(false, 'answer');
      f.hooks.slack = async (method, body) =>
        method === 'chat.postMessage' && !body.get('text')?.includes('could not deliver')
          ? json({ ok: false, error: 'channel_not_found' })
          : slackOK({ channel: 'C1', ts: '123.789' });
      await f.execute();
      expect(f.state.state).toBe('failed');
      const last = f.slackRequests.filter(({ method }) => method === 'chat.postMessage').at(-1)!;
      expect(last.body.get('text')).toContain('Slack could not deliver the reply');
      expect(last.body.get('thread_ts')).toBe('123.456');
    },
  );

  test.each([
    'ekm_access_denied',
    'msg_too_long',
    'restricted_action',
    'team_access_not_granted',
    'user_not_in_channel',
  ])('does not write a finished answer off on %s', async (error) => {
    const f = fixture();
    f.savedPlan(false, 'answer');
    f.hooks.slack = async () => json({ ok: false, error });
    await expect(f.execute()).rejects.toThrow('Delivery not confirmed');
    expect(f.state.state).not.toBe('failed');
  });

  test('writes a missing Stop subscription once, however often the status is tried', async () => {
    const f = fixture();
    f.bundle.gateway.nativeSessions = true;
    f.hooks.slack = async (method) =>
      method === 'agents.sessions.setStatus'
        ? slackOK({ warnings: ['missing_agent_session_stopped_event_subscription'] })
        : slackOK({ channel: 'C1', ts: '123.789' });
    await f.execute();
    const tries = f.slackRequests.filter(({ method }) => method === 'agents.sessions.setStatus');
    expect(tries.length).toBeGreaterThan(1);
    const warned = jest.mocked(f.log.warn).mock.calls;
    expect(warned.filter(([name]) => name === 'native_status_unavailable')).toEqual([
      [
        'native_status_unavailable',
        { app: 'A1', reason: 'missing_agent_session_stopped_event_subscription' },
      ],
    ]);
  });

  test.each(['delivered', 'failed'] as const)(
    'commits an oversized reply as %s after Slack rejects its blocks',
    async (state) => {
      const f = fixture();
      const text = Array.from(
        { length: 6 },
        (_, index) => `Section ${index}: ${'x'.repeat(2500)}`,
      ).join('\n\n');
      f.savedPlan(false, text);
      f.savedProgress();
      f.hooks.slack = async (method, body) => {
        if (method === 'chat.update') {
          expect(f.state.state).toBe('failed');
          expect(body.get('ts')).toBe('123.700');
          expect(body.get('text')).toContain('Slack could not deliver the reply');
          return slackOK({ channel: 'C1', ts: body.get('ts') });
        }
        if (method === 'chat.delete') return slackOK();
        const blocks: { text?: { text: string } }[] = JSON.parse(body.get('blocks') ?? '[]');
        const blockCharacters = blocks.reduce(
          (sum, block) => sum + (block.text?.text.length ?? 0),
          0,
        );
        if (blockCharacters > 13_000) return json({ ok: false, error: 'msg_blocks_too_long' });
        expect(body.get('blocks')).toBe('[]');
        expect(body.get('text')).toContain(text);
        expect(body.get('thread_ts')).toBe('123.456');
        return state === 'delivered'
          ? slackOK({ channel: 'C1', ts: '123.789' })
          : json({ ok: false, error: 'channel_not_found' });
      };
      await f.execute();
      expect(f.state.state).toBe(state);
      expect(f.state.receipts).toEqual([
        expect.objectContaining({
          attempts: 1,
          outcome: state === 'delivered' ? 'confirmed' : 'permanent_failure',
        }),
      ]);
      expect(f.slackRequests.map((request) => request.method)).toEqual([
        'chat.postMessage',
        'chat.postMessage',
        state === 'delivered' ? 'chat.delete' : 'chat.update',
      ]);
      expect(f.log.warn).toHaveBeenCalledWith(
        'slack_api_call_failed:chat.postMessage:200:msg_blocks_too_long',
      );
    },
  );

  test('retries the failed terminal commit without posting again or starting optional delivery', async () => {
    const f = fixture();
    f.savedPlan(true);
    /** A note about an answer that never arrived would read as if it had. */
    f.state.snapshot!.toolsLeftOut = 'tool_sign_in';
    f.hooks.slack = async () => json({ ok: false, error: 'channel_not_found' });
    let commits = 0;
    f.hooks.commit = () => (commits++ === 0 ? json({ error: 'unavailable' }, 503) : undefined);
    await expect(f.execute()).rejects.toThrow();
    expect(f.state.receipts[0]).toMatchObject({ attempts: 1, outcome: 'permanent_failure' });
    await f.execute();
    expect(f.state.state).toBe('failed');
    // The second is the short line that says the answer did not arrive.
    expect(f.slackRequests.map((request) => request.method)).toEqual([
      'chat.postMessage',
      'chat.postMessage',
    ]);
    expect(f.slackRequests[1].body.get('text')).toContain('Slack could not deliver the reply');
    expect(f.paths().filter((path) => path.endsWith('/commit'))).toHaveLength(2);
    expect(f.state.receipts.slice(1).every((receipt) => receipt.outcome === 'planned')).toBe(true);
  });

  test('reuses a saved immutable plan without preparing or reexecuting Responses', async () => {
    const f = fixture();
    f.savedPlan();
    f.state.snapshot!.text = 'Mutated snapshot must not render';
    await f.execute();
    expect(
      f.slackRequests.find((request) => request.method === 'chat.postMessage')?.body.get('text'),
    ).toContain('Saved final answer');
    expect(f.paths().some((path) => /response|advance|\/plan$/.test(path))).toBe(false);
    expect(f.state.state).toBe('delivered');
  });

  test.each(['unknown', 'inflight'] as const)(
    'never replays a required %s delivery',
    async (outcome) => {
      const f = fixture();
      f.savedPlan();
      f.state.receipts[0].outcome = outcome;
      await expect(f.execute()).rejects.toThrow('reconciliation');
      expect(f.slackRequests).toHaveLength(0);
      expect(f.paths().some((path) => /delivery\/begin|commit|yield/.test(path))).toBe(false);
    },
  );

  test('records an uncertain create once and holds it on recovery', async () => {
    const f = fixture();
    f.savedPlan();
    f.hooks.slack = async () => {
      throw new Error('Uncertain connection reset');
    };
    await expect(f.execute()).rejects.toThrow('not confirmed');
    expect(f.state.receipts[0]).toMatchObject({ outcome: 'unknown', attempts: 1 });
    await expect(f.execute()).rejects.toThrow('reconciliation');
    expect(f.slackRequests).toHaveLength(1);
    expect(f.paths().filter((path) => path.endsWith('/delivery/begin'))).toHaveLength(1);
  });

  test.each(['apiKey', 'requestKey', 'model', 'input'] as const)(
    'rejects a changed %s grant before Responses execution',
    async (field) => {
      const f = fixture();
      f.bundle.gateway.nativeSessions = true;
      if (field === 'apiKey' || field === 'requestKey') f.grant[field] = 'wrong';
      else f.grant.request[field] = 'wrong';
      await expect(f.execute()).rejects.toThrow(
        field === 'apiKey' ? 'Invalid run-bound response credential' : 'Invalid Responses grant',
      );
      expect(f.paths().some((path) => path.startsWith('/api/agents/'))).toBe(false);
    },
  );

  test('renews independently while a Slack create is slow', async () => {
    const f = fixture();
    f.savedPlan();
    f.lease.leaseExpiresAt = Date.now() + 60;
    f.hooks.slack = async () => {
      await delay(120);
      return slackOK({ channel: 'C1', ts: '123.789' });
    };
    await f.execute();
    expect(f.paths().filter((path) => path.endsWith('/renew')).length).toBeGreaterThan(1);
    expect(f.state.state).toBe('delivered');
    expect(f.paths().some((path) => path.endsWith('/yield'))).toBe(false);
  });

  test('uncertain renewal stops settlement and does not blindly yield an inflight create', async () => {
    const f = fixture();
    f.savedPlan();
    f.lease.leaseExpiresAt = Date.now() + 60;
    f.hooks.renew = async () => json({ error: 'unavailable' }, 503);
    f.hooks.slack = async () => {
      await delay(100);
      return slackOK({ channel: 'C1', ts: '123.789' });
    };
    f.log.warn = () => f.controller.abort();
    await f.worker.run(f.controller.signal);
    expect(f.paths().some((path) => path.endsWith('/renew'))).toBe(true);
    expect(f.state.receipts[0].outcome).toBe('inflight');
    expect(f.paths().some((path) => /delivery\/settle|commit|yield/.test(path))).toBe(false);
    expect(f.slackRequests).toHaveLength(1);
  });

  test('unknown progress is not replayed and cannot safely yield a waiting run', async () => {
    const f = fixture();
    f.state.progress = {
      revision: 1,
      rendererVersion: 'slack-progress-v1',
      text: 'Working',
      outcome: 'unknown',
      attempts: 1,
    };
    f.hooks.advance = () => {
      f.state.state = 'requires_action';
      f.state.snapshot = {
        status: 'requires_action',
        text: '',
        responseId: 'resp_test',
        elapsedMs: 10,
      };
    };
    f.log.warn = () => f.controller.abort();
    await f.worker.run(f.controller.signal);
    expect(f.slackRequests).toHaveLength(0);
    expect(f.paths().some((path) => /progress\/(begin|settle)|yield/.test(path))).toBe(false);
  });

  test('cleans terminal progress before persisting a final plan', async () => {
    const f = fixture();
    f.state.progress = {
      revision: 1,
      rendererVersion: 'slack-progress-v1',
      text: progressText(f.state),
      outcome: 'confirmed',
      attempts: 1,
      externalMessageKey: 'C1:123.700',
    };
    await f.execute();
    expect(f.slackRequests[0].method).toBe('chat.update');
    expect(f.slackRequests[0].body.get('text')).toBe(':white_check_mark: Completed.');
    const cleanup = f.paths().findIndex((path) => path.endsWith('/progress/settle'));
    const final = f.paths().findIndex((path) => path.endsWith('/run-1/plan'));
    expect(cleanup).toBeLessThan(final);
    expect(cleanup).toBeGreaterThan(-1);
  });

  test('checkpoint allocation and upload before completion, without a false failure notice', async () => {
    const f = fixture();
    f.savedPlan(true);
    await f.execute();
    expect(f.slackRequests.map((request) => request.method)).toEqual([
      'chat.postMessage',
      'files.getUploadURLExternal',
      'upload',
      'files.completeUploadExternal',
    ]);
    expect(
      f.requests
        .filter((request) => request.path.endsWith('/delivery/checkpoint'))
        .map((request) => request.body.upload),
    ).toEqual([
      { fileId: 'F1', stage: 'allocated' },
      { fileId: 'F1', stage: 'uploaded' },
    ]);
    expect(
      f.state.receipts.find((receipt) => receipt.operationId.includes(':artifact:')),
    ).toMatchObject({
      outcome: 'confirmed',
      externalFileId: 'F1',
      upload: { fileId: 'F1', stage: 'uploaded' },
    });
    expect(f.state.state).toBe('delivered');
  });

  test('unknown artifact completion retains its checkpoint and is never allocated/uploaded again', async () => {
    const f = fixture();
    f.savedPlan(true);
    f.hooks.slack = async (method) => {
      if (method === 'files.getUploadURLExternal')
        return slackOK({ file_id: 'F1', upload_url: 'http://127.0.0.1:8080/upload' });
      if (method === 'upload') return new Response('ok');
      if (method === 'files.completeUploadExternal')
        throw new Error('Connection lost after completion');
      return slackOK({ channel: 'C1', ts: '123.789' });
    };
    await f.execute();
    expect(
      f.state.receipts.find((receipt) => receipt.operationId.includes(':artifact:')),
    ).toMatchObject({ outcome: 'unknown', upload: { fileId: 'F1', stage: 'uploaded' } });
    const before = f.slackRequests.length;
    await f.execute();
    expect(f.slackRequests).toHaveLength(before);
    expect(
      f.slackRequests.filter((request) => request.method === 'files.getUploadURLExternal'),
    ).toHaveLength(1);
    expect(
      f.slackRequests.filter((request) => request.method === 'files.completeUploadExternal'),
    ).toHaveLength(1);
  });

  test('an inflight artifact checkpoint is held, never resumed by allocating a second file', async () => {
    const f = fixture();
    f.savedPlan(true);
    f.state.receipts[0].outcome = 'confirmed';
    const artifact = f.state.receipts.find((receipt) =>
      receipt.operationId.includes(':artifact:'),
    )!;
    artifact.outcome = 'inflight';
    artifact.attempts = 1;
    artifact.upload = { fileId: 'F-existing', stage: 'allocated' };
    await expect(f.execute()).rejects.toThrow('reconciliation');
    expect(f.slackRequests).toHaveLength(0);
    expect(f.paths().some((path) => /delivery\/begin|commit/.test(path))).toBe(false);
  });

  test('an invalid actor binding cannot create Responses or send Slack output', async () => {
    const f = fixture();
    f.state.admission.actor.appId = 'FOREIGN';
    await expect(f.execute()).rejects.toThrow('binding');
    expect(f.slackRequests).toHaveLength(0);
    expect(f.paths().some((path) => /prepare|agents\/v1/.test(path))).toBe(false);
  });

  test('falls back to the persisted text only after an explicit rich-block rejection', async () => {
    const f = fixture();
    f.savedPlan();
    f.hooks.slack = async (_method, body) =>
      body.has('blocks') && body.get('blocks') !== '[]'
        ? slackOK({ ok: false, error: 'invalid_blocks' })
        : slackOK({ channel: 'C1', ts: '123.789' });
    await f.execute();
    expect(f.slackRequests).toHaveLength(2);
    expect(f.slackRequests[0].body.get('text')).toBe(f.slackRequests[1].body.get('text'));
    expect(f.slackRequests[1].body.get('blocks')).toBe('[]');
    expect(f.paths().filter((path) => path.endsWith('/delivery/begin'))).toHaveLength(1);
    expect(f.state.receipts[0]).toMatchObject({ outcome: 'confirmed', attempts: 1 });
  });

  test('exhausted optional artifact retries settle as failed instead of blocking final answer commit', async () => {
    const f = fixture();
    f.savedPlan(true);
    f.state.receipts[0].outcome = 'confirmed';
    const receipt = f.state.receipts.find((item) => item.operationId.includes(':artifact:'))!;
    receipt.outcome = 'retryable';
    receipt.attempts = 5;
    await f.execute();
    expect(receipt.outcome).toBe('permanent_failure');
    expect(f.slackRequests.some((request) => request.method === 'files.getUploadURLExternal')).toBe(
      false,
    );
    expect(f.state.state).toBe('delivered');
  });

  test('does not yield when a renewal becomes uncertain while the independent renewer drains', async () => {
    const f = fixture();
    f.bundle.gateway.nativeSessions = true;
    f.lease.leaseExpiresAt = Date.now() + 60;
    f.hooks.renew = async () => {
      await delay(30);
      return json({ error: 'unavailable' }, 503);
    };
    f.hooks.response = async () => {
      await delay(25);
      return json({
        id: 'resp_test',
        object: 'response',
        model: 'agent-1',
        background: true,
        store: true,
        status: 'requires_action',
      });
    };
    f.hooks.advance = () => {
      f.state.state = 'requires_action';
      f.state.snapshot = {
        status: 'requires_action',
        text: '',
        responseId: 'resp_test',
        elapsedMs: 10,
      };
    };
    f.log.warn = () => f.controller.abort();
    await f.worker.run(f.controller.signal);
    expect(f.paths().some((path) => path.endsWith('/renew'))).toBe(true);
    expect(f.paths().some((path) => path.endsWith('/yield'))).toBe(false);
  });

  test('a lost allocation checkpoint acknowledgement cannot trigger binary upload or another allocation', async () => {
    const f = fixture();
    f.savedPlan(true);
    f.hooks.checkpoint = async () => {
      throw new Error('Checkpoint acknowledgement lost');
    };
    await expect(f.execute()).rejects.toThrow('Checkpoint acknowledgement lost');
    const receipt = f.state.receipts.find((item) => item.operationId.includes(':artifact:'))!;
    expect(receipt).toMatchObject({
      outcome: 'inflight',
      upload: { fileId: 'F1', stage: 'allocated' },
    });
    await expect(f.execute()).rejects.toThrow('reconciliation');
    expect(f.slackRequests.map((request) => request.method)).toEqual([
      'chat.postMessage',
      'files.getUploadURLExternal',
    ]);
  });

  test('verified unstarted cancellation never creates or polls a Response', async () => {
    const f = fixture();
    f.bundle.gateway.nativeSessions = true;
    f.state.cancellationRequested = true;
    f.hooks.prepare = () => ({
      settled: {
        ...f.state,
        state: 'delivering',
        snapshot: { text: '', status: 'cancelled', elapsedMs: 0 },
      },
    });
    await f.execute();
    expect(f.paths().some((path) => /agents\/v1|advance|response\/bind/.test(path))).toBe(false);
    expect(
      f.slackRequests.find((request) => request.method === 'chat.postMessage')?.body.get('text'),
    ).toContain('This request was cancelled');
  });

  test('a run that ended for want of a sign-in asks that user privately', async () => {
    const f = fixture();
    f.bundle.gateway.nativeSessions = true;
    f.hooks.prepare = () => {
      f.state.state = 'delivering';
      f.state.cancellationRequested = false;
      f.state.snapshot = {
        text: '',
        status: 'failed',
        failureCode: 'background_sign_in_required',
        elapsedMs: 0,
      };
      return {
        settled: structuredClone(f.state),
        signInUrl: 'https://chat.example.test/background-sign-in',
      };
    };
    await f.execute();

    const posted = f.slackRequests.filter(({ method }) => method === 'chat.postMessage');
    expect(posted).toHaveLength(1);
    expect(posted[0].body.get('text')).toBe(
      'This request could not be started. The reason is only for you, so I send it privately.',
    );
    const prompts = f.slackRequests.filter(({ method }) => method === 'chat.postEphemeral');
    expect(prompts).toHaveLength(1);
    expect(prompts[0].body.get('user')).toBe('U1');
    expect(prompts[0].body.get('text')).toContain('It needs your sign-in');
    expect(prompts[0].body.get('blocks')).toContain('https://chat.example.test/background-sign-in');
    expect(f.paths().some((path) => /agents\/v1/.test(path))).toBe(false);
  });

  test('a resumed planned sign-in failure still sends the private reason and link', async () => {
    const f = fixture();
    const url = 'https://chat.example.test/background-sign-in';
    f.state.state = 'delivering';
    f.state.snapshot = {
      text: '',
      status: 'failed',
      failureCode: 'background_sign_in_required',
      elapsedMs: 0,
    };
    f.state.signInUrl = url;
    f.state.plan = makeSlackPlan(f.state);
    f.state.receipts = f.state.plan.parts.map((part) => ({
      operationId: part.operationId,
      outcome: 'planned',
      attempts: 0,
    }));
    await f.execute();

    expect(f.paths().some((path) => path.endsWith('/response/prepare'))).toBe(false);
    const posted = f.slackRequests.filter(({ method }) => method === 'chat.postMessage');
    expect(posted).toHaveLength(1);
    expect(posted[0].body.get('text')).toBe(
      'This request could not be started. The reason is only for you, so I send it privately.',
    );
    const prompts = f.slackRequests.filter(({ method }) => method === 'chat.postEphemeral');
    expect(prompts).toHaveLength(1);
    expect(prompts[0].body.get('user')).toBe('U1');
    expect(prompts[0].body.get('text')).toContain('It needs your sign-in');
    expect(prompts[0].body.get('blocks')).toContain(url);
  });

  test('unproved cancellation without a Response cursor is held instead of creating new work', async () => {
    const f = fixture();
    f.bundle.gateway.nativeSessions = true;
    f.state.cancellationRequested = true;
    delete f.grant.responseId;
    await expect(f.execute()).rejects.toThrow('awaits reconciliation');
    expect(f.paths().some((path) => /agents\/v1|advance|response\/bind/.test(path))).toBe(false);
  });

  test('a canonical cancellation polls only the exact bound Response cancellation route', async () => {
    const f = fixture();
    f.bundle.gateway.nativeSessions = true;
    f.state.cancellationRequested = true;
    f.hooks.advance = () => {
      f.state.state = 'delivering';
      f.state.snapshot = { text: '', status: 'cancelled', responseId: 'resp_test', elapsedMs: 0 };
    };
    await f.execute();
    expect(
      f.requests
        .filter((request) => request.path.startsWith('/api/agents/'))
        .map((request) => request.path),
    ).toEqual(['/api/agents/v1/responses/resp_test/cancel']);
    expect(
      f.slackRequests
        .filter((request) => request.method === 'agents.sessions.setStatus')
        .map((request) => request.body.get('status')),
    ).toEqual(['processing', 'active']);
  });

  test('requires-action uses native suspended state and one safe actor-lane yield', async () => {
    const f = fixture();
    f.bundle.gateway.nativeSessions = true;
    f.hooks.advance = () => {
      f.state.state = 'requires_action';
      f.state.snapshot = {
        status: 'requires_action',
        text: '',
        responseId: 'resp_test',
        elapsedMs: 10,
      };
    };
    await f.worker.run(f.controller.signal);
    expect(f.slackRequests.map((request) => [request.method, request.body.get('status')])).toEqual([
      ['agents.sessions.setStatus', 'processing'],
      ['agents.sessions.setStatus', 'suspended'],
    ]);
    expect(f.paths().filter((path) => path.endsWith('/yield'))).toHaveLength(1);
    expect(f.paths().some((path) => path.endsWith('/commit'))).toBe(false);
  });
});

describe('optional delivery and uncertain execution boundaries', () => {
  function trace(f: ReturnType<typeof fixture>) {
    const part = {
      operationId: 'run-1:trace:0',
      kind: 'message' as const,
      required: false,
      text: '<https://chat.example.com/session|View session>',
      traceUrl: 'https://chat.example.com/session',
    };
    f.state.plan!.parts.push(part);
    f.state.receipts.push({ operationId: part.operationId, outcome: 'planned', attempts: 0 });
    return part;
  }
  test('an exhausted optional message cannot hold a confirmed required answer or cause a repost', async () => {
    const f = fixture();
    f.savedPlan();
    f.state.receipts[0].outcome = 'confirmed';
    f.state.plan!.parts.push({
      operationId: 'notice',
      kind: 'message',
      required: false,
      text: 'Attachment unavailable',
    });
    f.state.receipts.push({
      operationId: 'notice',
      outcome: 'retryable',
      attempts: 5,
      retryAt: Date.now() + 60000,
    });
    await f.execute();
    expect(f.state.state).toBe('delivered');
    expect(f.slackRequests).toHaveLength(0);
  });
  test('a trace omitted by the latest view after answer delivery is skipped before receipt lookup', async () => {
    const f = fixture();
    f.savedPlan();
    const part = trace(f);
    f.hooks.slack = async () => {
      f.state.plan!.parts = f.state.plan!.parts.filter((p) => p.operationId !== part.operationId);
      f.state.receipts = f.state.receipts.filter((p) => p.operationId !== part.operationId);
      return slackOK({ channel: 'C1', ts: '123.789' });
    };
    await f.execute();
    expect(f.state.state).toBe('delivered');
    expect(f.slackRequests).toHaveLength(1);
    expect(f.slackRequests[0].body.get('text')).not.toContain(part.traceUrl);
  });
  test.each(['trace_unavailable', 'stale_fence'])(
    'only the exact trace authority outcome is skippable: %s',
    async (code) => {
      const f = fixture();
      f.savedPlan();
      f.state.receipts[0].outcome = 'confirmed';
      const part = trace(f);
      f.hooks.begin = (body) =>
        body.operationId === part.operationId ? json({ error: code }, 409) : undefined;
      if (code === 'trace_unavailable') {
        await f.execute();
        expect(f.state.state).toBe('delivered');
      } else {
        await expect(f.execute()).rejects.toThrow('HTTP 409');
        expect(f.state.state).toBe('delivering');
      }
      expect(f.slackRequests).toHaveLength(0);
    },
  );
  test('native status success still publishes recovery guidance and suppresses stale review controls', async () => {
    const f = fixture();
    f.bundle.gateway.nativeSessions = true;
    f.hooks.advance = () => {
      f.state.state = 'requires_action';
      f.state.snapshot = {
        status: 'requires_action',
        text: '',
        elapsedMs: 10,
        responseId: 'resp_test',
        recovery: 'execution_state_unavailable',
        pendingAction: { actionId: 'stale', kind: 'tool_approval', expiresAt: Date.now() + 60000 },
      };
    };
    await f.worker.run(f.controller.signal);
    const warning = f.slackRequests.find((r) => r.method === 'chat.postMessage')!;
    expect(warning.body.get('text')).toContain('do not repeat actions');
    expect(warning.body.get('text')).toContain('reconcile');
    expect(warning.body.get('blocks')).not.toContain('channel_run_review');
    expect(f.slackRequests.some((r) => r.method === 'agents.sessions.setStatus')).toBe(true);
    expect(f.paths().some((p) => p.endsWith('/yield'))).toBe(true);
    f.state.cancellationRequested = true;
    expect(progressText(f.state)).toContain('Cancellation requested.');
    expect(progressText(f.state)).toContain('do not repeat actions');
  });
});

describe('several runs at once', () => {
  /** One gateway over several runs, each of another person in another thread. */
  function crowd(size: number) {
    const runs = Array.from({ length: size }, (_, index) => {
      const f = fixture();
      const id = index + 1;
      const { admission } = f.state;
      f.state.runId = f.lease.fence.runId = `run-${id}`;
      admission.externalThreadKey = `C1:${id}.456`;
      admission.actor.externalUserId = `U${id}`;
      f.grant.apiKey = `sk-bound-${id}`;
      f.grant.requestKey = `channel:run-${id}`;
      delete f.grant.responseId;
      return f;
    });
    const [{ config, log, slackTransport, slackRequests }] = runs;
    const queue = [...runs];
    const working = { now: 0, most: 0 };
    const backend: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/claim')) {
        const next = queue.shift();
        if (!next) return new Response(null, { status: 204 });
        working.most = Math.max(working.most, ++working.now);
        return json({
          run: structuredClone(next.state),
          fence: { ...next.lease.fence, owner: JSON.parse(String(init?.body)).owner },
          leaseExpiresAt: Date.now() + 60_000,
        });
      }
      const key = new Headers(init?.headers).get('authorization');
      const f =
        runs.find(
          ({ state, grant }) =>
            url.includes(`/${state.runId}/`) || key === `Bearer ${grant.apiKey}`,
        ) ?? runs[0];
      if (url.endsWith('/yield')) {
        working.now--;
        queue.push(f);
        return new Response(null, { status: 204 });
      }
      if (url.endsWith('/commit')) working.now--;
      return f.backend(input, init);
    };
    const gateway = () =>
      new ChannelWorker(
        config,
        new ChannelClient(config, backend),
        new SlackClient(config, log, slackTransport),
        log,
      );
    /** Runs a gateway until `done` holds, then stops it and waits for it to end. */
    const work = async (concurrency: number, done = () => delivered(runs)) => {
      const controller = new AbortController();
      const ended = gateway().run(controller.signal, concurrency);
      while (!done()) await delay(5);
      controller.abort();
      await ended;
    };
    const texts = (id: number, method = 'chat.postMessage') =>
      slackRequests
        .filter((r) => r.method === method && r.body.get('thread_ts') === `${id}.456`)
        .map((r) => r.body.get('text'));
    return { runs, queue, working, work, gateway, texts, log, slackRequests };
  }
  const delivered = (runs: ReturnType<typeof fixture>[]) =>
    runs.every(({ state }) => state.state === 'delivered');
  const created = (f: ReturnType<typeof fixture>) =>
    json({
      id: 'resp_test',
      object: 'response',
      model: f.bundle.agent.id,
      background: true,
      store: true,
      status: 'completed',
    });
  const answered = [':hourglass_flowing_sand: Working…', expect.stringContaining('Final answer')];

  test('every person is served while the others are still being started', async () => {
    const c = crowd(3);
    let started = 0;
    let open = () => {};
    const all = new Promise<void>((resolve) => (open = resolve));
    for (const f of c.runs)
      f.hooks.response = async () => {
        if (++started === c.runs.length) open();
        await all;
        return created(f);
      };
    await c.work(16);
    for (const id of [1, 2, 3]) expect(c.texts(id)).toEqual(answered);
    expect(c.log.warn).not.toHaveBeenCalled();
  });

  test('a run that hangs does not delay the one after it', async () => {
    const c = crowd(2);
    const [slow, fast] = c.runs;
    slow.hooks.response = async () => {
      while (fast.state.state !== 'delivered') await delay(5);
      return created(slow);
    };
    await c.work(2);
    expect(c.texts(1)).toEqual(answered);
    expect(c.texts(2)).toEqual(answered);
  });

  test('never works on more runs than allowed, and every run gets its turn', async () => {
    const c = crowd(5);
    for (const f of c.runs)
      f.hooks.response = async () => {
        await delay(20);
        return created(f);
      };
    await c.work(2);
    expect(c.working.most).toBe(2);
    for (const id of [1, 2, 3, 4, 5]) expect(c.texts(id)).toEqual(answered);
  });

  test('a stopped gateway ends all its turns, and the next one finishes each run once', async () => {
    const c = crowd(3);
    const finish = c.runs.map(({ hooks }) => hooks.advance);
    const advanced = new Set<string>();
    for (const { hooks, state } of c.runs)
      hooks.advance = () => {
        advanced.add(state.runId);
        state.snapshot = { status: 'running', text: '', responseId: 'resp_test', elapsedMs: 1 };
      };
    await c.work(16, () => advanced.size === 3);
    const before = c.runs.map(({ requests }) => requests.length);
    await delay(50);
    expect(c.runs.map(({ requests }) => requests.length)).toEqual(before);

    c.runs.forEach(({ hooks }, index) => (hooks.advance = finish[index]));
    c.queue.push(...c.runs);
    await c.work(16);
    for (const id of [1, 2, 3]) expect(c.texts(id)).toEqual(answered);
  });

  test('a run claimed again waits until its earlier turn has ended', async () => {
    const c = crowd(1);
    c.queue.push(c.runs[0]);
    const worker = c.gateway();
    const controller = new AbortController();
    const ends: (() => void)[] = [];
    jest
      .spyOn(worker, 'process')
      .mockImplementation(() => new Promise<void>((resolve) => ends.push(resolve)));
    const ended = worker.run(controller.signal, 4);
    while (c.queue.length) await delay(5);
    await delay(20);
    expect(ends).toHaveLength(1);
    ends[0]();
    while (ends.length < 2) await delay(5);
    controller.abort();
    ends[1]();
    await ended;
  });

  test.each([
    ['concurrent_runs_exceeded', 'you already have the most requests running'],
    ['rate_limit_exceeded', 'you sent many requests in a short time'],
  ])('says that a run waits for %s, and then answers it once', async (code, reason) => {
    const c = crowd(1);
    const [f] = c.runs;
    const updates = () =>
      c.slackRequests.filter((r) => r.method === 'chat.update').map((r) => r.body.get('text'));
    f.hooks.response = async () => {
      delete f.hooks.response;
      return json({ error: { message: 'limit', type: 'rate_limit_error', code } }, 429);
    };
    const warnings = jest.mocked(c.log.warn).mock.calls;
    let again = false;
    await c.work(16, () => {
      // Its lease ends and the run is claimed again.
      if (!again && warnings.length) {
        f.lease.fence.epoch++;
        again = Boolean(c.queue.push(f));
      }
      return delivered(c.runs);
    });
    expect(updates()[0]).toContain(reason);
    expect(updates()[1]).toBe(':hourglass_flowing_sand: Working…');
    expect(c.texts(1)).toEqual(answered);
    expect(warnings).toEqual([['channel_service_rate_limited']]);
  });

  describe('a start that LibreChat refuses', () => {
    const refusedBy = (f: ReturnType<typeof fixture>, status: number, body: object) => {
      f.hooks.response = async () => json(body, status);
      f.hooks.prepare = () => {
        const refusal = f.requests.at(-1)?.body.refused;
        if (!refusal) return f.grant;
        f.state.state = 'delivering';
        f.state.snapshot = { status: 'failed', text: '', elapsedMs: 1, failureCode: refusal };
        return { settled: structuredClone(f.state) };
      };
      return () =>
        f.requests.filter((r) => r.path.endsWith('/response/prepare')).map((r) => r.body.refused);
    };

    test.each([
      [403, { error: { code: 'terms_not_accepted' } }, 'accept the terms'],
      [403, { error: { code: 'TWO_FACTOR_ENROLLMENT_REQUIRED' } }, 'two-factor'],
      [404, { error: { code: 'model_not_found' } }, 'Ask your administrator, or use another agent'],
      [404, { error: { code: 'response_not_found' } }, 'Start a new thread'],
      [400, { error: { code: 'content_policy_violation' } }, 'moderation'],
      [403, { message: 'private detail' }, 'This request could not be started.'],
      [400, { error: { code: 'private_code', message: 'private detail' } }, 'could not be started'],
    ])('for good (%i %j) ends with one reply that says so', async (status, body, reason) => {
      const c = crowd(1);
      const refusals = refusedBy(c.runs[0], status, body);
      await c.work(16);
      expect(refusals()).toEqual([undefined, expect.any(String)]);
      expect(c.texts(1)).toEqual([
        ':hourglass_flowing_sand: Working…',
        expect.stringContaining(reason),
      ]);
      expect(JSON.stringify([c.texts(1), refusals()])).not.toContain('private');
      expect(c.log.warn).not.toHaveBeenCalled();
    });

    test.each([
      [403, { error: { code: 'access_denied', message: 'No access' } }, "don't have access"],
      [429, { error: { code: 'insufficient_quota' } }, 'balance'],
    ])('for the sender alone (%i %j) says why only to them', async (status, body, reason) => {
      const c = crowd(1);
      refusedBy(c.runs[0], status, body);
      await c.work(16);
      expect(c.texts(1).at(-1)).toBe(
        'This request could not be started. The reason is only for you, so I send it privately.',
      );
      const told = c.slackRequests.filter(({ method }) => method === 'chat.postEphemeral');
      expect(told.map((request) => [request.body.get('user'), request.body.get('text')])).toEqual([
        ['U1', expect.stringContaining(reason)],
      ]);
    });

    test.each([
      [403, { error: { code: 'api_key_authority_changed' } }],
      [404, 'Not Found'],
      [409, { error: { code: 'account_deletion_in_progress' } }],
      [429, { error: { code: 'concurrent_runs_exceeded' } }],
      [503, { error: { code: 'access_denied' } }],
    ])('for now (%i %j) is tried again later', async (status, body) => {
      const c = crowd(1);
      const refusals = refusedBy(c.runs[0], status, Object(body));
      await c.work(16, () => jest.mocked(c.log.warn).mock.calls.length > 0);
      expect(refusals()).toEqual([undefined]);
      expect(c.texts(1)).toEqual([':hourglass_flowing_sand: Working…']);
    });

    test('by a server that is still the older version is answered on a later try', async () => {
      const c = crowd(1);
      const [f] = c.runs;
      const refusals = refusedBy(f, 403, { error: { code: 'api_key_authority_changed' } });
      let again = false;
      await c.work(16, () => {
        // Its lease ends, and the next claim reaches a server that knows the request.
        if (!again && jest.mocked(c.log.warn).mock.calls.length) {
          delete f.hooks.response;
          f.lease.fence.epoch++;
          again = Boolean(c.queue.push(f));
        }
        return delivered(c.runs);
      });
      expect(refusals()).toEqual([undefined, undefined]);
      expect(c.texts(1)).toEqual(answered);
    });

    test('because an earlier start sent other words goes on with the answer to that start', async () => {
      const c = crowd(1);
      const [f] = c.runs;
      const refusals = refusedBy(f, 409, { error: { code: 'idempotency_conflict' } });
      f.hooks.prepare = () => {
        if (!f.requests.at(-1)?.body.refused) return f.grant;
        delete f.hooks.response;
        return { ...f.grant, responseId: 'resp_test' };
      };
      await c.work(16, () => delivered(c.runs) || jest.mocked(c.log.warn).mock.calls.length > 0);
      expect(refusals()).toEqual([undefined, 'start_refused']);
      expect(c.texts(1)).toEqual(answered);
    });

    test.each(['C1', 'G1'])(
      'for want of a sign-in in %s posts the neutral line and sends one private message',
      async (channel) => {
        const c = crowd(1);
        const [f] = c.runs;
        Object.assign(f.state.admission, {
          externalChannelId: channel,
          externalThreadKey: `${channel}:1.456`,
          externalMessageKey: `${channel}:1.457`,
        });
        f.hooks.slack = async () => slackOK({ channel, ts: '123.800' });
        const url = 'https://chat.example.test/background-sign-in';
        const refusals = refusedBy(f, 401, { error: { code: 'background_sign_in_required' } });
        const prepare = f.hooks.prepare;
        f.hooks.prepare = () => {
          const prepared = prepare?.() ?? f.grant;
          return prepared.settled ? { ...prepared, signInUrl: url } : prepared;
        };
        await c.work(16);
        expect(refusals()).toEqual([undefined, 'background_sign_in_required']);
        expect(c.texts(1)).toEqual([
          ':hourglass_flowing_sand: Working…',
          'This request could not be started. The reason is only for you, so I send it privately.',
        ]);
        expect(JSON.stringify(c.texts(1))).not.toContain(url);
        expect(JSON.stringify(c.texts(1))).not.toContain('It needs your sign-in');
        const asked = c.slackRequests.filter(({ method }) => method === 'chat.postEphemeral');
        expect(asked).toHaveLength(1);
        expect(asked[0].body.get('user')).toBe('U1');
        expect(asked[0].body.get('text')).toContain('It needs your sign-in');
        expect(asked[0].body.get('blocks')).toContain(url);
      },
    );

    test('for want of a sign-in asks in a direct chat with the reply itself', async () => {
      const c = crowd(1);
      const [f] = c.runs;
      Object.assign(f.state.admission, {
        externalChannelId: 'D1',
        externalThreadKey: 'D1:1.456',
        externalMessageKey: 'D1:1.457',
      });
      f.hooks.slack = async () => slackOK({ channel: 'D1', ts: '123.800' });
      const url = 'https://chat.example.test/background-sign-in';
      refusedBy(f, 401, { error: { code: 'background_sign_in_required' } });
      const prepare = f.hooks.prepare;
      f.hooks.prepare = () => {
        const prepared = prepare?.() ?? f.grant;
        return prepared.settled ? { ...prepared, signInUrl: url } : prepared;
      };
      await c.work(16);
      const reply = c.texts(1).at(-1);
      expect(reply).toContain('It needs your sign-in');
      expect(reply).toContain(`<${url}|Sign in>`);
      expect(c.slackRequests.filter(({ method }) => method === 'chat.postEphemeral')).toEqual([]);
      expect(
        c.slackRequests.filter(({ body }) => body.get('text')?.includes('sign-in')),
      ).toHaveLength(1);
    });

    test('goes on with an answer that an earlier start had stored', async () => {
      const c = crowd(1);
      const [f] = c.runs;
      refusedBy(f, 403, { error: { code: 'access_denied' } });
      f.hooks.prepare = () => {
        if (!f.requests.at(-1)?.body.refused) return f.grant;
        delete f.hooks.response;
        return { ...f.grant, responseId: 'resp_test' };
      };
      await c.work(16);
      expect(c.texts(1)).toEqual(answered);
    });

    test('is tried again when LibreChat does not know refusals yet', async () => {
      const c = crowd(1);
      const [f] = c.runs;
      refusedBy(f, 403, { error: { code: 'access_denied' } });
      f.hooks.prepare = () => f.grant;
      await c.work(16, () => jest.mocked(c.log.warn).mock.calls.length > 0);
      expect(c.texts(1)).toEqual([':hourglass_flowing_sand: Working…']);
    });
  });

  test('a restarted gateway takes back the waiting text of the one before it', async () => {
    const c = crowd(1);
    const [f] = c.runs;
    f.hooks.response = async () =>
      json({ error: { type: 'rate_limit_error', code: 'concurrent_runs_exceeded' } }, 429);
    await c.work(16, () => jest.mocked(c.log.warn).mock.calls.length > 0);

    delete f.hooks.response;
    f.lease.fence.epoch++;
    c.queue.push(f);
    await c.work(16);
    const updates = c.slackRequests.filter((r) => r.method === 'chat.update');
    expect(updates.map((r) => r.body.get('text')).slice(0, 2)).toEqual([
      expect.stringContaining('Waiting'),
      ':hourglass_flowing_sand: Working…',
    ]);
    expect(c.texts(1)).toEqual(answered);
  });
});

describe('what the status message says while the agent works', () => {
  type Poll = { activity?: ChannelRunActivity; text?: string; elapsedMs: number };
  /** Each poll reports what the agent does; after the last one the answer is final. */
  function works(f: ReturnType<typeof fixture>, polls: Poll[], mode: 'auto' | 'off' = 'auto') {
    f.bundle.delivery = {
      maxDeliveryParts: 100,
      preview: {
        mode,
        taskDisplayMode: 'timeline',
        intervalMs: 250,
        appendsPerMinute: 60,
        startsPerMinute: 10,
        statusIntervalMs: 10_000,
      },
    };
    let poll = 0;
    let shift = 0;
    const clock = Date.now.bind(Date);
    jest.spyOn(Date, 'now').mockImplementation(() => clock() + shift);
    f.lease.leaseExpiresAt = clock() + 3_600_000;
    f.hooks.advance = () => {
      const next = polls[poll++];
      delete f.state.live;
      if (!next) {
        f.state.state = 'delivering';
        f.state.snapshot = {
          status: 'completed',
          text: 'Final answer',
          responseId: 'resp_test',
          elapsedMs: 9,
        };
        return;
      }
      const { activity, text = '', elapsedMs } = next;
      shift = elapsedMs;
      f.state.state = 'executing';
      f.state.snapshot = { status: 'running', text: '', responseId: 'resp_test', elapsedMs };
      if (activity || text) f.state.live = { text, length: text.length, activity };
    };
  }
  const shown = (f: ReturnType<typeof fixture>) =>
    f.slackRequests
      .filter(({ method, body }) => method === 'chat.update' && body.get('text')?.includes('…'))
      .map(({ body }) => body.get('text'));
  const recorded = (f: ReturnType<typeof fixture>) =>
    f.requests.filter(({ path }) => path.endsWith('/progress/plan')).map(({ body }) => body.text);
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('names a long silent start and how long it takes, without recording it', async () => {
    const f = fixture();
    works(f, [
      { activity: 'thinking', elapsedMs: 2000 },
      { activity: 'thinking', elapsedMs: 14_000 },
      { activity: 'writing', text: 'Hello', elapsedMs: 16_000 },
    ]);
    await f.execute();
    expect(shown(f)).toEqual([
      ':hourglass_flowing_sand: Thinking…',
      ':hourglass_flowing_sand: Thinking… 10 s',
      ':hourglass_flowing_sand: Writing…',
    ]);
    expect(recorded(f).filter((text) => text?.includes('…'))).toEqual([
      ':hourglass_flowing_sand: Working…',
    ]);
    const [first] = f.slackRequests.filter(({ method }) => method === 'chat.update');
    expect(first.body.get('blocks')).toContain('channel_run_cancel');
  });

  test('changes at most once per interval until the agent writes', async () => {
    const f = fixture();
    works(f, [
      { activity: 'thinking', elapsedMs: 1000 },
      { activity: 'tools', elapsedMs: 3000 },
      { activity: 'thinking', elapsedMs: 5000 },
    ]);
    await f.execute();
    expect(shown(f)).toEqual([':hourglass_flowing_sand: Thinking…']);
  });

  test('a failed update is dropped and the answer arrives as always', async () => {
    const f = fixture();
    works(f, [{ activity: 'thinking', elapsedMs: 1000 }]);
    f.hooks.slack = async (method, body) =>
      method === 'chat.update' && body.get('text')?.includes('Thinking')
        ? json({ ok: false, error: 'internal_error' }, 500)
        : slackOK({ channel: 'C1', ts: '123.800' });
    await f.execute();
    expect(f.log.warn).toHaveBeenCalledWith('live_status_unavailable');
    expect(shown(f)).toHaveLength(1);
    expect(f.state.progress?.outcome).toBe('confirmed');
    expect(f.state.state).toBe('delivered');
  });

  test('a channel that shows nothing early keeps its plain status', async () => {
    const f = fixture();
    works(f, [{ activity: 'thinking', elapsedMs: 30_000 }], 'off');
    await f.execute();
    expect(shown(f)).toEqual([]);
  });

  test('says a requested cancellation, not what the agent does', async () => {
    const f = fixture();
    works(f, [{ activity: 'thinking', elapsedMs: 30_000 }]);
    f.state.cancellationRequested = true;
    await f.execute();
    expect(shown(f)).toEqual([]);
  });

  test.each<[Poll, string]>([
    [{ elapsedMs: 9000 }, 'Working…'],
    [{ elapsedMs: 10_500 }, 'Working… 10 s'],
    [{ activity: 'tools', elapsedMs: 60_000 }, 'Using tools… 1 min'],
    [{ activity: 'thinking', elapsedMs: 101_000 }, 'Thinking… 1 min 40 s'],
    [{ activity: 'writing', elapsedMs: 101_000 }, 'Writing…'],
  ])('shows %p as "%s"', ({ activity, elapsedMs }, expected) => {
    const f = fixture();
    f.state.snapshot = { status: 'running', text: '', responseId: 'resp_test', elapsedMs };
    f.state.live = { text: '', length: 0, activity };
    expect(liveStatusText(f.state, 10_000)).toBe(`:hourglass_flowing_sand: ${expected}`);
  });
});

describe('streamed preview of the answer so far', () => {
  /** Each poll shows the next text while the run works; after the last one the answer is final. */
  function writes(f: ReturnType<typeof fixture>, texts: string[], final = 'Final answer') {
    f.bundle.delivery = {
      maxDeliveryParts: 100,
      preview: {
        mode: 'auto',
        taskDisplayMode: 'timeline',
        intervalMs: 250,
        appendsPerMinute: 60,
        startsPerMinute: 10,
        statusIntervalMs: 10_000,
      },
    };
    // Each advance represents one poll. A timer firing a millisecond early must
    // not push the last append into the final stopStream call.
    const start = Date.now();
    let poll = 0;
    jest.spyOn(Date, 'now').mockImplementation(() => start + poll * 1000);
    f.hooks.advance = () => {
      const text = texts[poll++];
      if (text === undefined) {
        f.state.state = 'delivering';
        delete f.state.live;
        f.state.snapshot = {
          status: 'completed',
          text: final,
          responseId: 'resp_test',
          elapsedMs: 9,
        };
        return;
      }
      f.state.state = 'executing';
      f.state.snapshot = { status: 'running', text: '', responseId: 'resp_test', elapsedMs: 1 };
      f.state.live = { text, length: text.length };
    };
  }
  const calls = (f: ReturnType<typeof fixture>, method: string) =>
    f.slackRequests.filter((request) => request.method === method);
  const methods = (f: ReturnType<typeof fixture>) =>
    f.slackRequests.map((request) => request.method).filter((method) => method.startsWith('chat.'));

  test('starts one stream, adds only new text, stops it, then replaces it with the final answer', async () => {
    const f = fixture();
    writes(f, ['Hello', 'Hello wor', 'Hello world']);
    f.bundle.delivery.preview!.taskDisplayMode = 'off';
    f.hooks.slack = async (method) =>
      method === 'chat.startStream'
        ? slackOK({ channel: 'C1', ts: '555.001' })
        : slackOK({ channel: 'C1', ts: '123.800' });
    await f.execute();
    const start = calls(f, 'chat.startStream');
    expect(start).toHaveLength(1);
    expect(start[0].body.get('markdown_text')).toBe('Hello');
    expect(start[0].body.get('thread_ts')).toBe('123.456');
    expect(start[0].body.get('recipient_team_id')).toBe('T1');
    expect(start[0].body.get('recipient_user_id')).toBe('U1');
    expect(calls(f, 'chat.appendStream').map((r) => r.body.get('markdown_text'))).toEqual([
      ' wor',
      'ld',
    ]);
    const order = methods(f);
    const stop = order.indexOf('chat.stopStream');
    expect(stop).toBeGreaterThan(order.lastIndexOf('chat.appendStream'));
    expect(order.lastIndexOf('chat.postMessage')).toBeGreaterThan(stop);
    expect(calls(f, 'chat.delete').map((r) => r.body.get('ts'))).toContain('555.001');
    expect(f.state.preview).toMatchObject({
      outcome: 'confirmed',
      externalMessageKey: 'C1:555.001',
    });
    expect(f.state.state).toBe('delivered');
  }, 20_000);

  test('a stream whose start could not be recorded is removed again', async () => {
    const f = fixture();
    writes(f, ['Hello', 'Hello world']);
    f.hooks.slack = async (method) =>
      method === 'chat.startStream'
        ? slackOK({ channel: 'C1', ts: '555.001' })
        : slackOK({ channel: 'C1', ts: '123.800' });
    const backend = f.backend.getMockImplementation();
    if (!backend) throw new Error('Missing backend fixture');
    f.backend.mockImplementation(async (input, init) =>
      new URL(String(input)).pathname.endsWith('/preview/settle')
        ? json({ error: 'unavailable' }, 503)
        : backend(input, init),
    );
    await expect(f.execute()).rejects.toThrow();
    expect(calls(f, 'chat.delete').map((r) => r.body.get('ts'))).toEqual(['555.001']);
  }, 20_000);

  test('a start that cannot be recorded is deleted even when stopping it times out', async () => {
    const f = fixture();
    writes(f, ['Hello', 'Hello world']);
    f.hooks.slack = async (method) => {
      if (method === 'chat.startStream') return slackOK({ channel: 'C1', ts: '555.001' });
      if (method === 'chat.stopStream') {
        await delay(2100);
        throw new Error('timed out');
      }
      return slackOK({ channel: 'C1', ts: '123.800' });
    };
    const backend = f.backend.getMockImplementation();
    if (!backend) throw new Error('Missing backend fixture');
    f.backend.mockImplementation(async (input, init) =>
      new URL(String(input)).pathname.endsWith('/preview/settle')
        ? json({ error: 'unavailable' }, 503)
        : backend(input, init),
    );
    await expect(f.execute()).rejects.toThrow();
    expect(calls(f, 'chat.delete').map((r) => r.body.get('ts'))).toEqual(['555.001']);
  }, 20_000);

  test.each([
    ['its first text', ['```librechat-presentation\n{']],
    [
      'added text',
      ['Here:', 'Here:\n```librechat-presentation\n{', 'Here:\n```librechat-presentation\n{"a"'],
    ],
  ])(
    'a formatted view in %s stops the stream at once, not at the end',
    async (_, texts) => {
      const f = fixture();
      writes(
        f,
        texts.map((text) => (texts.length === 1 ? `Intro ${text}` : text)),
      );
      let stopsBeforeFinal = 0;
      f.hooks.slack = async (method) => {
        if (method === 'chat.startStream') return slackOK({ channel: 'C1', ts: '555.001' });
        if (method === 'chat.stopStream' && f.state.state === 'executing') stopsBeforeFinal++;
        return slackOK({ channel: 'C1', ts: '123.800' });
      };
      await f.execute();
      expect(stopsBeforeFinal).toBe(1);
      expect(calls(f, 'chat.stopStream')).toHaveLength(1);
      expect(f.state.state).toBe('delivered');
    },
    20_000,
  );

  test.each([
    [true, 'suspended'],
    [false, null],
  ])(
    'a pause keeps the session waiting when native sessions are %p',
    async (native, status) => {
      const f = fixture();
      writes(f, ['Hello']);
      f.bundle.gateway.nativeSessions = native;
      const grow = f.hooks.advance;
      let poll = 0;
      f.hooks.advance = () => {
        if (poll++ === 0) return grow?.();
        f.state.state = 'requires_action';
        f.state.snapshot = {
          status: 'requires_action',
          text: '',
          responseId: 'resp_test',
          elapsedMs: 2,
        };
      };
      f.hooks.slack = async (method) =>
        method === 'chat.startStream'
          ? slackOK({ channel: 'C1', ts: '555.001' })
          : slackOK({ channel: 'C1', ts: '123.800' });
      await expect(f.execute()).rejects.toThrow();
      expect(calls(f, 'chat.stopStream').map((r) => r.body.get('session_status'))).toEqual([
        status,
      ]);
    },
    20_000,
  );

  test("a server that does not offer previews gets exactly today's calls", async () => {
    const f = fixture();
    writes(f, ['Hello', 'Hello world']);
    f.bundle.delivery = { maxDeliveryParts: 100 };
    await f.execute();
    expect(methods(f).some((method) => method.includes('Stream'))).toBe(false);
    expect(f.paths().some((path) => path.includes('/preview/'))).toBe(false);
  }, 20_000);

  test('a refused start leaves no preview, delivers as today and is remembered for the workspace', async () => {
    const f = fixture();
    writes(f, ['Hello', 'Hello world']);
    f.hooks.slack = async (method) =>
      method === 'chat.startStream'
        ? json({ ok: false, error: 'not_allowed_token_type' })
        : slackOK({ channel: 'C1', ts: '123.800' });
    await f.execute();
    expect(calls(f, 'chat.startStream')).toHaveLength(1);
    expect(calls(f, 'chat.appendStream')).toHaveLength(0);
    expect(f.state.preview).toMatchObject({
      outcome: 'permanent_failure',
      errorCode: 'stream_refused',
    });
    expect(f.log.info).toHaveBeenCalledWith('stream_capability_refused', {
      reason: 'not_allowed_token_type',
    });
    expect(f.state.state).toBe('delivered');
  }, 20_000);

  test('a start whose outcome is unknown is never repeated and the answer still arrives', async () => {
    const f = fixture();
    writes(f, ['Hello', 'Hello world', 'Hello world!']);
    f.hooks.slack = async (method) =>
      method === 'chat.startStream'
        ? json({ ok: false, error: 'internal_error' })
        : slackOK({ channel: 'C1', ts: '123.800' });
    await f.execute();
    expect(calls(f, 'chat.startStream')).toHaveLength(1);
    expect(f.state.preview).toMatchObject({ outcome: 'unknown' });
    expect(f.state.state).toBe('delivered');
  }, 20_000);

  test('updates a stream less often while another answer of the workspace is growing', async () => {
    const f = fixture();
    writes(f, ['Hello', 'Hello a', 'Hello a b', 'Hello a b c'], 'Hello a b c d');
    f.bundle.delivery.preview!.taskDisplayMode = 'off';
    f.bundle.delivery.preview!.appendsPerMinute = 80;
    f.hooks.slack = async (method) =>
      slackOK({ channel: 'C1', ts: method.endsWith('Stream') ? '555.001' : '123.800' });
    const previews = new Previews();
    const now = Date.now();
    previews.keep('run-2', {
      key: 'C1:777.001',
      team: 'T1',
      channel: 'C1',
      ts: '777.001',
      shown: 'Other',
      startedAt: now,
      lastWrite: now,
      closed: false,
    });
    const worker = new ChannelWorker(
      f.config,
      new ChannelClient(f.config, f.backend),
      new SlackClient(f.config, f.log, f.slackTransport),
      f.log,
      previews,
    );
    await worker.process({ ...f.lease, run: structuredClone(f.state) }, f.controller.signal);
    // A look each second, and 80 updates a minute for two streams: one every 1.5 seconds.
    expect(calls(f, 'chat.appendStream').map((r) => r.body.get('markdown_text'))).toEqual([' a b']);
  }, 20_000);

  test("another process's stream is only stopped, never added to", async () => {
    const f = fixture();
    writes(f, ['Hello world', 'Hello world, again']);
    f.state.preview = {
      rendererVersion: 'slack-preview-v1',
      outcome: 'confirmed',
      attempts: 1,
      externalMessageKey: 'C1:555.001',
    };
    const worker = new ChannelWorker(
      f.config,
      new ChannelClient(f.config, f.backend),
      new SlackClient(f.config, f.log, f.slackTransport),
      f.log,
      new Previews(),
    );
    await worker.process({ ...f.lease, run: structuredClone(f.state) }, f.controller.signal);
    expect(calls(f, 'chat.stopStream')).toHaveLength(1);
    expect(calls(f, 'chat.startStream')).toHaveLength(0);
    expect(calls(f, 'chat.appendStream')).toHaveLength(0);
  }, 20_000);

  test('text that no longer begins with what is shown stops the stream instead of adding to it', async () => {
    const f = fixture();
    writes(f, ['Hello', 'Goodbye', 'Goodbye now']);
    f.hooks.slack = async (method) =>
      method === 'chat.startStream'
        ? slackOK({ channel: 'C1', ts: '555.001' })
        : slackOK({ channel: 'C1', ts: '123.800' });
    await f.execute();
    expect(calls(f, 'chat.appendStream')).toHaveLength(0);
    expect(calls(f, 'chat.stopStream')).toHaveLength(1);
    expect(f.log.warn).toHaveBeenCalledWith('preview_text_diverged');
  }, 20_000);

  test("Slack's own stop asks LibreChat to cancel the run and stops adding text", async () => {
    const f = fixture();
    writes(f, ['Hello', 'Hello world', 'Hello world!']);
    f.hooks.slack = async (method) => {
      if (method === 'chat.startStream') return slackOK({ channel: 'C1', ts: '555.001' });
      if (method === 'chat.appendStream') return json({ ok: false, error: 'stopped_by_user' });
      return slackOK({ channel: 'C1', ts: '123.800' });
    };
    await f.execute();
    expect(calls(f, 'chat.appendStream')).toHaveLength(1);
    const cancel = f.requests.find((request) => request.path.endsWith('/cancel'));
    expect(cancel?.body).toMatchObject({ revision: 'revision-1', externalChannelId: 'C1' });
    expect(calls(f, 'chat.stopStream').length).toBeGreaterThanOrEqual(1);
  }, 20_000);

  test('a pause for input stops the stream where it is', async () => {
    const f = fixture();
    writes(f, ['Hello']);
    let poll = 0;
    const grow = f.hooks.advance;
    f.hooks.advance = () => {
      if (poll++ === 0) return grow?.();
      f.state.state = 'requires_action';
      f.state.snapshot = {
        status: 'requires_action',
        text: '',
        responseId: 'resp_test',
        elapsedMs: 2,
      };
      f.state.live = { text: 'Hello there', length: 11 };
    };
    f.hooks.slack = async (method) =>
      method === 'chat.startStream'
        ? slackOK({ channel: 'C1', ts: '555.001' })
        : slackOK({ channel: 'C1', ts: '123.800' });
    await expect(f.execute()).rejects.toThrow();
    expect(calls(f, 'chat.startStream')).toHaveLength(1);
    expect(calls(f, 'chat.appendStream')).toHaveLength(0);
    expect(calls(f, 'chat.stopStream')).toHaveLength(1);
  }, 20_000);

  test('finalizes a single-part streamed reply in place with remaining tail and trailing blocks', async () => {
    const f = fixture();
    f.bundle.gateway.nativeSessions = true;
    f.state.conversationUrl = 'https://chat.example.com/c/conv-1';
    writes(f, ['Hello', 'Hello wor', 'Hello world'], 'Hello world!');
    f.hooks.slack = async (method) =>
      method === 'chat.startStream' || method === 'chat.stopStream'
        ? slackOK({ channel: 'C1', ts: '555.001' })
        : slackOK({ channel: 'C1', ts: '123.800' });
    await f.execute();
    expect(calls(f, 'chat.postMessage')).toHaveLength(0);
    expect(calls(f, 'chat.delete')).toHaveLength(0);
    const stops = calls(f, 'chat.stopStream');
    expect(stops).toHaveLength(1);
    expect(stops[0].body.get('ts')).toBe('555.001');
    expect(JSON.parse(stops[0].body.get('chunks') ?? '[]')).toEqual([
      { type: 'markdown_text', text: '!' },
    ]);
    expect(stops[0].body.get('session_status')).toBe('active');
    const blocks = JSON.parse(stops[0].body.get('blocks') ?? '[]');
    expect(blocks.map((block: { type: string }) => block.type)).toEqual([
      'context',
      'context_actions',
    ]);
    expect(f.state.receipts[0]).toMatchObject({
      outcome: 'confirmed',
      externalMessageKey: 'C1:555.001',
    });
    expect(f.state.state).toBe('delivered');
  }, 20_000);

  test('a reply finished in place stays, and only the status message above it goes', async () => {
    const f = fixture();
    writes(f, ['Hello', 'Hello world'], 'Hello world!');
    f.hooks.slack = async (method, body) =>
      slackOK({
        channel: 'C1',
        ts: method === 'chat.startStream' ? '555.001' : (body.get('ts') ?? '123.800'),
      });
    await f.execute();
    expect(f.state.receipts[0].externalMessageKey).toBe('C1:555.001');
    expect(calls(f, 'chat.delete').map((r) => r.body.get('ts'))).toEqual(['123.800']);
    expect(f.log.warn).not.toHaveBeenCalled();
    expect(f.state.state).toBe('delivered');
  }, 20_000);

  test.each([
    ['closing inline backtick', 'Use `value`', '`'],
    ['closing code fence', 'Run:\n```sh\necho hi\n```', '```'],
    ['trailing less-than sign', 'Check a <', '<'],
  ])(
    'flushes a withheld %s when finalizing a stream in place',
    async (_label, answer, tail) => {
      const f = fixture();
      f.bundle.gateway.nativeSessions = true;
      writes(f, [answer], answer);
      f.bundle.delivery.preview!.taskDisplayMode = 'off';
      f.hooks.slack = async (method) =>
        method === 'chat.startStream' || method === 'chat.stopStream'
          ? slackOK({ channel: 'C1', ts: '555.001' })
          : slackOK({ channel: 'C1', ts: '123.800' });
      await f.execute();
      expect(calls(f, 'chat.postMessage')).toHaveLength(0);
      expect(calls(f, 'chat.stopStream')[0].body.get('markdown_text')).toBe(tail);
      expect(f.state.state).toBe('delivered');
    },
    20_000,
  );

  test('falls back to postMessage and cleans up the preview if in-place stopStream is rejected', async () => {
    const f = fixture();
    writes(f, ['Hello', 'Hello world'], 'Hello world!');
    f.hooks.slack = async (method) => {
      if (method === 'chat.startStream') return slackOK({ channel: 'C1', ts: '555.001' });
      if (method === 'chat.stopStream')
        return json({ ok: false, error: 'message_not_in_streaming_state' });
      return slackOK({ channel: 'C1', ts: '123.800' });
    };
    await f.execute();
    expect(calls(f, 'chat.stopStream')).toHaveLength(1);
    const posts = calls(f, 'chat.postMessage');
    expect(posts.at(-1)?.body.get('text')).toContain('Hello world!');
    expect(calls(f, 'chat.delete').map((r) => r.body.get('ts'))).toContain('555.001');
    expect(f.state.receipts[0]).toMatchObject({
      outcome: 'confirmed',
      externalMessageKey: 'C1:123.800',
    });
    expect(f.state.state).toBe('delivered');
  }, 20_000);

  test.each(['msg_too_long', 'streaming_mode_mismatch', 'invalid_chunks'])(
    'delivers one normal answer when Slack rejects finalization with %s',
    async (error) => {
      const f = fixture();
      writes(f, ['Hello', 'Hello world'], 'Hello world!');
      f.hooks.slack = async (method, body) => {
        if (method === 'chat.startStream') return slackOK({ channel: 'C1', ts: '555.001' });
        if (method === 'chat.stopStream' && body.has('chunks')) return json({ ok: false, error });
        return slackOK({ channel: 'C1', ts: '123.800' });
      };
      await f.execute();
      expect(f.log.warn).toHaveBeenCalledWith(`slack_api_call_failed:chat.stopStream:200:${error}`);
      const answers = calls(f, 'chat.postMessage').filter(({ body }) =>
        body.get('text')?.includes('Hello world!'),
      );
      expect(answers).toHaveLength(1);
      expect(calls(f, 'chat.delete').map(({ body }) => body.get('ts'))).toContain('555.001');
      expect(f.state.state).toBe('delivered');
    },
    20_000,
  );

  test('holds an uncertain final write without posting the answer again', async () => {
    const f = fixture();
    writes(f, ['Hello'], 'Hello world!');
    f.hooks.slack = async (method) => {
      if (method === 'chat.stopStream') throw new Error('Connection reset');
      return slackOK({ channel: 'C1', ts: method === 'chat.startStream' ? '555.001' : '123.800' });
    };
    await expect(f.execute()).rejects.toThrow('not confirmed');
    await expect(f.execute()).rejects.toThrow('reconciliation');
    expect(f.state.receipts[0]).toMatchObject({ outcome: 'unknown', attempts: 1 });
    expect(
      calls(f, 'chat.postMessage').some(({ body }) => body.get('text')?.includes('Hello world!')),
    ).toBe(false);
  });

  test('falls back to postMessage for multi-part replies and deletes the preview', async () => {
    const f = fixture();
    const tableReply = 'Intro\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\nOutro';
    writes(f, ['Intro'], tableReply);
    f.hooks.slack = async (method) =>
      method === 'chat.startStream'
        ? slackOK({ channel: 'C1', ts: '555.001' })
        : slackOK({ channel: 'C1', ts: '123.800' });
    await f.execute();
    expect(calls(f, 'chat.stopStream')).toHaveLength(1);
    expect(calls(f, 'chat.stopStream')[0].body.get('blocks')).toBeNull();
    expect(calls(f, 'chat.delete').map((r) => r.body.get('ts'))).toContain('555.001');
    expect(f.state.state).toBe('delivered');
  }, 20_000);

  test('names the active tool in liveStatusText while keeping mentions neutralized', () => {
    const f = fixture();
    f.state.snapshot = { status: 'running', text: '', responseId: 'resp_test', elapsedMs: 20_000 };
    f.state.live = {
      text: '',
      length: 0,
      activity: 'tools',
      tasks: [
        { id: 't1', name: 'init', status: 'complete' },
        { id: 't2', name: 'search_docs <!channel>', status: 'in_progress' },
      ],
    };
    const label = liveStatusText(f.state, 10_000);
    expect(label).toContain('Running search_docs');
    expect(label).toContain('20 s');
    expect(label).not.toContain('<!channel>');
  });

  test('streams task_update and plan_update chunks in timeline/plan modes and completes open tasks on finalize', async () => {
    const f = fixture();
    f.bundle.delivery.preview = {
      mode: 'auto',
      taskDisplayMode: 'plan',
      intervalMs: 250,
      appendsPerMinute: 60,
      startsPerMinute: 10,
      statusIntervalMs: 10_000,
    };
    let step = 0;
    f.hooks.advance = () => {
      step++;
      if (step === 1) {
        f.state.snapshot = { status: 'running', text: '', responseId: 'resp_test', elapsedMs: 100 };
        f.state.live = {
          text: '',
          length: 0,
          activity: 'tools',
          tasks: [{ id: 'tc-1', name: 'search_docs', status: 'in_progress' }],
        };
      } else if (step === 2) {
        f.state.snapshot = {
          status: 'running',
          text: '',
          responseId: 'resp_test',
          elapsedMs: 1200,
        };
        f.state.live = {
          text: 'Found it',
          length: 8,
          activity: 'writing',
          tasks: [
            { id: 'tc-1', name: 'search_docs', status: 'complete' },
            { id: 'tc-2', name: 'format_reply', status: 'in_progress' },
          ],
        };
      } else {
        f.state.state = 'delivering';
        delete f.state.live;
        f.state.tasks = [
          { id: 'tc-1', name: 'search_docs', status: 'complete' },
          { id: 'tc-2', name: 'format_reply', status: 'complete' },
        ];
        f.state.snapshot = {
          status: 'completed',
          text: 'Found it in docs.',
          responseId: 'resp_test',
          elapsedMs: 2200,
        };
      }
    };
    f.hooks.slack = async (method) =>
      method === 'chat.startStream' || method === 'chat.stopStream'
        ? slackOK({ channel: 'C1', ts: '555.001' })
        : slackOK({ channel: 'C1', ts: '123.800' });
    await f.execute();

    const start = calls(f, 'chat.startStream')[0];
    expect(start.body.get('task_display_mode')).toBe('plan');
    const startChunks = JSON.parse(start.body.get('chunks') ?? '[]') as Array<
      Record<string, unknown>
    >;
    expect(startChunks).toEqual([
      { type: 'plan_update', title: 'Working through steps' },
      { type: 'task_update', id: 'tc-1', title: 'search_docs', status: 'in_progress' },
    ]);

    const append = calls(f, 'chat.appendStream')[0];
    const appendChunks = JSON.parse(append.body.get('chunks') ?? '[]') as Array<
      Record<string, unknown>
    >;
    expect(appendChunks).toEqual([
      { type: 'task_update', id: 'tc-1', title: 'search_docs', status: 'complete' },
      { type: 'task_update', id: 'tc-2', title: 'format_reply', status: 'in_progress' },
      { type: 'markdown_text', text: 'Found it' },
    ]);

    const stop = calls(f, 'chat.stopStream')[0];
    const stopChunks = JSON.parse(stop.body.get('chunks') ?? '[]') as Array<
      Record<string, unknown>
    >;
    expect(stopChunks).toEqual([
      { type: 'task_update', id: 'tc-2', title: 'format_reply', status: 'complete' },
      { type: 'markdown_text', text: ' in docs.' },
    ]);
    expect(f.state.state).toBe('delivered');
  }, 20_000);

  test.each(['invalid_arg_name', 'invalid_chunks'])(
    'falls back to plain markdown_text streaming after %s',
    async (error) => {
      const f = fixture();
      writes(f, ['Hello', 'Hello world', 'Hello world again'], 'Hello world again!');
      const advance = f.hooks.advance;
      f.hooks.advance = () => {
        advance?.();
        if (f.state.live)
          f.state.live.tasks = [
            {
              id: 'tc-1',
              name: 'search_docs',
              status: f.state.live.text === 'Hello' ? 'in_progress' : 'complete',
            },
          ];
      };
      f.hooks.slack = async (method, body) => {
        if (method === 'chat.startStream' && body.get('chunks')) return json({ ok: false, error });
        if (method === 'chat.startStream' || method === 'chat.stopStream')
          return slackOK({ channel: 'C1', ts: '555.001' });
        return slackOK({ channel: 'C1', ts: '123.800' });
      };
      await f.execute();
      const starts = calls(f, 'chat.startStream');
      expect(starts[0].body.get('chunks')).toBeTruthy();
      expect(starts[1].body.get('markdown_text')).toBe('Hello world');
      expect(calls(f, 'chat.appendStream')[0].body.get('markdown_text')).toBe(' again');
      expect(calls(f, 'chat.stopStream')[0].body.get('markdown_text')).toBe('!');
      expect(f.state.state).toBe('delivered');
    },
    20_000,
  );

  test('appends task_update chunks when a stream starts with text preamble before calling a tool', async () => {
    const f = fixture();
    f.bundle.delivery.preview = {
      mode: 'auto',
      taskDisplayMode: 'timeline',
      intervalMs: 250,
      appendsPerMinute: 60,
      startsPerMinute: 10,
      statusIntervalMs: 10_000,
    };
    let step = 0;
    f.hooks.advance = () => {
      step++;
      if (step === 1) {
        f.state.snapshot = { status: 'running', text: '', responseId: 'resp_test', elapsedMs: 100 };
        f.state.live = { text: 'Checking docs...', length: 16, activity: 'writing' };
      } else if (step === 2) {
        f.state.snapshot = {
          status: 'running',
          text: '',
          responseId: 'resp_test',
          elapsedMs: 1200,
        };
        f.state.live = {
          text: 'Checking docs...',
          length: 16,
          activity: 'tools',
          tasks: [{ id: 'tc-late', name: 'search_docs', status: 'in_progress' }],
        };
      } else {
        f.state.state = 'delivering';
        delete f.state.live;
        f.state.tasks = [{ id: 'tc-late', name: 'search_docs', status: 'complete' }];
        f.state.snapshot = {
          status: 'completed',
          text: 'Checking docs... All set.',
          responseId: 'resp_test',
          elapsedMs: 2200,
        };
      }
    };
    f.hooks.slack = async (method) =>
      method === 'chat.startStream' || method === 'chat.stopStream'
        ? slackOK({ channel: 'C1', ts: '555.001' })
        : slackOK({ channel: 'C1', ts: '123.800' });
    await f.execute();
    expect(JSON.parse(calls(f, 'chat.startStream')[0].body.get('chunks') ?? '[]')).toEqual([
      { type: 'markdown_text', text: 'Checking docs...' },
    ]);
    const appendChunks = JSON.parse(
      calls(f, 'chat.appendStream')[0].body.get('chunks') ?? '[]',
    ) as Array<Record<string, unknown>>;
    expect(appendChunks).toEqual([
      { type: 'task_update', id: 'tc-late', title: 'search_docs', status: 'in_progress' },
    ]);
    const stopChunks = JSON.parse(
      calls(f, 'chat.stopStream')[0].body.get('chunks') ?? '[]',
    ) as Array<Record<string, unknown>>;
    expect(stopChunks).toEqual([
      { type: 'task_update', id: 'tc-late', title: 'search_docs', status: 'complete' },
      { type: 'markdown_text', text: ' All set.' },
    ]);
    expect(f.state.state).toBe('delivered');
  }, 20_000);

  test.each(['timeline', 'plan'] as const)(
    'keeps %s chunks for text-only append and stop after the last task update',
    async (mode) => {
      const f = fixture();
      writes(f, ['', 'Found it'], 'Found it!');
      f.bundle.delivery.preview!.taskDisplayMode = mode;
      const advance = f.hooks.advance;
      f.hooks.advance = () => {
        advance?.();
        if (f.state.live)
          f.state.live.tasks = [{ id: 'tc-1', name: 'search_docs', status: 'complete' }];
      };
      f.hooks.slack = async (method) =>
        slackOK({ channel: 'C1', ts: method.endsWith('Stream') ? '555.001' : '123.800' });
      await f.execute();
      expect(
        ['chat.appendStream', 'chat.stopStream'].map((method) =>
          JSON.parse(calls(f, method)[0].body.get('chunks') ?? '[]'),
        ),
      ).toEqual([
        [{ type: 'markdown_text', text: 'Found it' }],
        [{ type: 'markdown_text', text: '!' }],
      ]);
      expect(f.state.receipts[0].externalMessageKey).toBe('C1:555.001');
      expect(f.state.state).toBe('delivered');
    },
    20_000,
  );

  test('preserves failed tool outcomes on stream finalization when the agent recovers between polls', async () => {
    const f = fixture();
    f.bundle.delivery.preview = {
      mode: 'auto',
      taskDisplayMode: 'timeline',
      intervalMs: 250,
      appendsPerMinute: 60,
      startsPerMinute: 10,
      statusIntervalMs: 10_000,
    };
    let step = 0;
    f.hooks.advance = () => {
      step++;
      if (step === 1) {
        f.state.snapshot = { status: 'running', text: '', responseId: 'resp_test', elapsedMs: 100 };
        f.state.live = {
          text: '',
          length: 0,
          activity: 'tools',
          tasks: [{ id: 'tc-fail', name: 'search_docs', status: 'in_progress' }],
        };
      } else {
        f.state.state = 'delivering';
        delete f.state.live;
        f.state.tasks = [
          { id: 'tc-fail', name: 'search_docs', status: 'error' },
          { id: 'tc-recover', name: 'cached_lookup', status: 'complete' },
        ];
        f.state.snapshot = {
          status: 'completed',
          text: 'Used cached answer after search failed.',
          responseId: 'resp_test',
          elapsedMs: 1200,
        };
      }
    };
    f.hooks.slack = async (method) =>
      method === 'chat.startStream' || method === 'chat.stopStream'
        ? slackOK({ channel: 'C1', ts: '555.001' })
        : slackOK({ channel: 'C1', ts: '123.800' });
    await f.execute();
    const stopChunks = JSON.parse(
      calls(f, 'chat.stopStream')[0].body.get('chunks') ?? '[]',
    ) as Array<Record<string, unknown>>;
    expect(stopChunks).toEqual([
      { type: 'task_update', id: 'tc-fail', title: 'search_docs', status: 'error' },
      { type: 'task_update', id: 'tc-recover', title: 'cached_lookup', status: 'complete' },
      { type: 'markdown_text', text: 'Used cached answer after search failed.' },
    ]);
    expect(f.state.state).toBe('delivered');
  }, 20_000);

  test('preserves outcome for an early in_progress task even after more than 20 subsequent tool calls', async () => {
    const f = fixture();
    f.bundle.delivery.preview = {
      mode: 'auto',
      taskDisplayMode: 'timeline',
      intervalMs: 250,
      appendsPerMinute: 60,
      startsPerMinute: 10,
      statusIntervalMs: 10_000,
    };
    let step = 0;
    f.hooks.advance = () => {
      step++;
      if (step === 1) {
        f.state.snapshot = { status: 'running', text: '', responseId: 'resp_test', elapsedMs: 100 };
        f.state.live = {
          text: '',
          length: 0,
          activity: 'tools',
          tasks: [{ id: 'tc-0', name: 'early_lookup', status: 'in_progress' }],
        };
      } else {
        f.state.state = 'delivering';
        delete f.state.live;
        f.state.tasks = [
          { id: 'tc-0', name: 'early_lookup', status: 'complete' },
          ...Array.from({ length: 22 }, (_, i) => ({
            id: `tc-${i + 1}`,
            name: `step_${i + 1}`,
            status: 'complete' as const,
          })),
        ];
        f.state.snapshot = {
          status: 'completed',
          text: 'Finished many steps.',
          responseId: 'resp_test',
          elapsedMs: 1500,
        };
      }
    };
    f.hooks.slack = async (method) =>
      method === 'chat.startStream' || method === 'chat.stopStream'
        ? slackOK({ channel: 'C1', ts: '555.001' })
        : slackOK({ channel: 'C1', ts: '123.800' });
    await f.execute();
    const stopChunks = JSON.parse(
      calls(f, 'chat.stopStream')[0].body.get('chunks') ?? '[]',
    ) as Array<Record<string, unknown>>;
    expect(stopChunks[0]).toEqual({
      type: 'task_update',
      id: 'tc-0',
      title: 'early_lookup',
      status: 'complete',
    });
    expect(stopChunks.filter((c) => c.type === 'task_update')).toHaveLength(21);
    expect(stopChunks[stopChunks.length - 1]).toEqual({
      type: 'markdown_text',
      text: 'Finished many steps.',
    });
    expect(f.state.state).toBe('delivered');
  }, 20_000);
});

describe('dynamic native session and Assistant thread titles', () => {
  test('derives concise titles from first user prompt and falls back to agent name', () => {
    expect(deriveThreadTitle('<@U12345> Summarize the Q4 launch blockers', 'Assistant')).toBe(
      'Summarize the Q4 launch blockers',
    );
    expect(deriveThreadTitle('<@U12345>   ', 'Support')).toBe('Support conversation');
    const longTitle = deriveThreadTitle(
      'Please compare the database migration timings across staging and production clusters in detail',
    )!;
    expect([...longTitle].length).toBeLessThanOrEqual(60);
    expect(longTitle.endsWith('…')).toBe(true);
  });

  test('sets dynamic assistant thread title on turn 1 in DM threads and skips setTitle on channel threads', async () => {
    expect(DEFAULT_CHANNEL_GATEWAY_POLICY.nativeSessions).toBe(true);

    const dm = fixture();
    dm.bundle.gateway.nativeSessions = true;
    dm.state.admission.externalChannelId = 'D1';
    dm.state.admission.externalThreadKey = 'D1:123.456';
    dm.state.admission.externalMessageKey = 'D1:123.457';
    dm.state.admission.input = '<@BOT1> Check deployment health';
    dm.grant.request.input = dm.state.admission.input;
    dm.hooks.slack = async (method) =>
      method === 'agents.sessions.setStatus'
        ? json({ ok: false, error: 'unknown_method' })
        : slackOK({ channel: 'D1', ts: '123.800' });
    await dm.execute();
    const setTitle = dm.slackRequests.filter((r) => r.method === 'assistant.threads.setTitle');
    expect(setTitle).toHaveLength(1);
    expect(setTitle[0].body.get('channel_id')).toBe('D1');
    expect(setTitle[0].body.get('thread_ts')).toBe('123.456');
    expect(setTitle[0].body.get('title')).toBe('Check deployment health');
    const setStatus = dm.slackRequests.find((r) => r.method === 'agents.sessions.setStatus');
    expect(setStatus?.body.get('title')).toBe('Check deployment health');

    const channel = fixture();
    channel.bundle.gateway.nativeSessions = true;
    channel.state.admission.input = 'Check deployment health';
    channel.grant.request.input = channel.state.admission.input;
    await channel.execute();
    expect(channel.slackRequests.filter((r) => r.method === 'assistant.threads.setTitle')).toEqual(
      [],
    );
    expect(
      channel.slackRequests
        .find((r) => r.method === 'agents.sessions.setStatus')
        ?.body.get('title'),
    ).toBe('Check deployment health');

    const followUp = fixture();
    followUp.bundle.gateway.nativeSessions = true;
    followUp.state.sequence = 2;
    followUp.state.admission.externalChannelId = 'D1';
    followUp.state.admission.externalThreadKey = 'D1:123.456';
    followUp.state.admission.externalMessageKey = 'D1:123.458';
    followUp.hooks.slack = async () => slackOK({ channel: 'D1', ts: '123.801' });
    await followUp.execute();
    expect(followUp.slackRequests.filter((r) => r.method === 'assistant.threads.setTitle')).toEqual(
      [],
    );
    expect(
      followUp.slackRequests
        .filter((r) => r.method === 'agents.sessions.setStatus')
        .every((r) => r.body.get('title') === null),
    ).toBe(true);
  });

  test('proactively sends an actor-private ephemeral approval card once per tool_approval pause', async () => {
    const f = fixture();
    const expiresAt = Date.now() + 60_000;
    const sentApprovals = new Map<string, number>([['expired:entry', Date.now() - 1000]]);
    const originalFetch = (f.worker as unknown as { client: { transport: typeof fetch } }).client
      .transport;
    const wrappedFetch: typeof fetch = async (input, init) => {
      if (String(input).endsWith('/claim')) {
        const body = init?.body ? (JSON.parse(String(init.body)) as { owner?: string }) : {};
        return json({
          run: structuredClone(f.state),
          fence: { ...f.lease.fence, owner: body.owner ?? '' },
          leaseExpiresAt: Date.now() + 60_000,
        });
      }
      if (String(input).endsWith('/review')) {
        return json({
          url: 'https://chat.example/review',
          actionId: 'act-1',
          pendingAction: {
            actionId: 'act-1',
            expiresAt,
            payload: {
              type: 'tool_approval',
              action_requests: [
                { name: 'query_db', arguments: { env: 'staging' }, tool_call_id: 'tc-1' },
              ],
              review_configs: [
                {
                  action_name: 'query_db',
                  tool_call_id: 'tc-1',
                  allowed_decisions: ['approve', 'reject'],
                  allow_always: true,
                },
              ],
            },
          },
        });
      }
      return originalFetch(input, init);
    };
    const worker = new ChannelWorker(
      (f.worker as unknown as { config: ReturnType<typeof loadConfig> }).config,
      new ChannelClient(
        (f.worker as unknown as { config: ReturnType<typeof loadConfig> }).config,
        wrappedFetch,
      ),
      (f.worker as unknown as { slack: SlackClient }).slack,
      f.log,
      new Previews(),
      sentApprovals,
    );
    f.hooks.advance = () => {
      f.state.state = 'requires_action';
      f.state.snapshot = {
        status: 'requires_action',
        text: '',
        responseId: 'resp_test',
        elapsedMs: 10,
        pendingAction: { actionId: 'act-1', kind: 'tool_approval', expiresAt },
      };
    };
    expect(await worker.tick(new AbortController().signal)).toBe(true);
    const ephemerals = f.slackRequests.filter((r) => r.method === 'chat.postEphemeral');
    expect(ephemerals).toHaveLength(1);
    expect(ephemerals[0].body.get('user')).toBe('U1');
    expect(ephemerals[0].body.get('blocks')).toContain('channel_native_approve_once');
    expect(ephemerals[0].body.get('blocks')).toContain('channel_native_approve_session');
    expect(ephemerals[0].body.get('blocks')).toContain('env\\nstaging');

    expect(sentApprovals.has('expired:entry')).toBe(false);
    // A second tick sharing sentApprovals does not spam duplicate ephemeral cards.
    const secondWorker = new ChannelWorker(
      (f.worker as unknown as { config: ReturnType<typeof loadConfig> }).config,
      new ChannelClient(
        (f.worker as unknown as { config: ReturnType<typeof loadConfig> }).config,
        wrappedFetch,
      ),
      (f.worker as unknown as { slack: SlackClient }).slack,
      f.log,
      new Previews(),
      sentApprovals,
    );
    expect(await secondWorker.tick(new AbortController().signal)).toBe(true);
    expect(f.slackRequests.filter((r) => r.method === 'chat.postEphemeral')).toHaveLength(1);
  });

  test('caches inline-ineligible approvals across ticks and retries definite retryable ephemeral failures', async () => {
    const f = fixture();
    const expiresAt = Date.now() + 60_000;
    const sentApprovals = new Map<string, number>();
    let reviewCalls = 0;
    const originalFetch = (f.worker as unknown as { client: { transport: typeof fetch } }).client
      .transport;
    const withRepeatableClaim =
      (onReview: () => Response): typeof fetch =>
      async (input, init) => {
        if (String(input).endsWith('/claim')) {
          const body = init?.body ? (JSON.parse(String(init.body)) as { owner?: string }) : {};
          return json({
            run: structuredClone(f.state),
            fence: { ...f.lease.fence, owner: body.owner ?? '' },
            leaseExpiresAt: Date.now() + 60_000,
          });
        }
        if (String(input).endsWith('/review')) return onReview();
        return originalFetch(input, init);
      };
    const makeWorker = (transport: typeof fetch) =>
      new ChannelWorker(
        (f.worker as unknown as { config: ReturnType<typeof loadConfig> }).config,
        new ChannelClient(
          (f.worker as unknown as { config: ReturnType<typeof loadConfig> }).config,
          transport,
        ),
        (f.worker as unknown as { slack: SlackClient }).slack,
        f.log,
        new Previews(),
        sentApprovals,
      );

    // Inline-ineligible multi-call approval should only read /review once across ticks.
    const ineligibleFetch = withRepeatableClaim(() => {
      reviewCalls++;
      return json({
        url: 'https://chat.example/review',
        actionId: 'act-multi',
        pendingAction: {
          actionId: 'act-multi',
          expiresAt,
          payload: {
            type: 'tool_approval',
            action_requests: [
              { name: 'tool_a', arguments: {}, tool_call_id: 'tc-a' },
              { name: 'tool_b', arguments: {}, tool_call_id: 'tc-b' },
            ],
            review_configs: [
              { action_name: 'tool_a', tool_call_id: 'tc-a', allowed_decisions: ['approve'] },
              { action_name: 'tool_b', tool_call_id: 'tc-b', allowed_decisions: ['approve'] },
            ],
          },
        },
      });
    });
    f.hooks.advance = () => {
      f.state.state = 'requires_action';
      f.state.snapshot = {
        status: 'requires_action',
        text: '',
        responseId: 'resp_test',
        elapsedMs: 10,
        pendingAction: { actionId: 'act-multi', kind: 'tool_approval', expiresAt },
      };
    };
    expect(await makeWorker(ineligibleFetch).tick(new AbortController().signal)).toBe(true);
    expect(await makeWorker(ineligibleFetch).tick(new AbortController().signal)).toBe(true);
    expect(reviewCalls).toBe(1);
    expect(f.slackRequests.filter((r) => r.method === 'chat.postEphemeral')).toHaveLength(0);

    // A rate-limited ephemeral failure (429) honors Retry-After cooldown before retrying.
    let retryReviewCalls = 0;
    const eligibleFetch = withRepeatableClaim(() => {
      retryReviewCalls++;
      return json({
        url: 'https://chat.example/review',
        actionId: 'act-retry',
        pendingAction: {
          actionId: 'act-retry',
          expiresAt,
          payload: {
            type: 'tool_approval',
            action_requests: [{ name: 'query_db', arguments: {}, tool_call_id: 'tc-1' }],
            review_configs: [
              {
                action_name: 'query_db',
                tool_call_id: 'tc-1',
                allowed_decisions: ['approve', 'reject'],
              },
            ],
          },
        },
      });
    });
    f.hooks.advance = () => {
      f.state.state = 'requires_action';
      f.state.snapshot = {
        status: 'requires_action',
        text: '',
        responseId: 'resp_test',
        elapsedMs: 10,
        pendingAction: { actionId: 'act-retry', kind: 'tool_approval', expiresAt },
      };
    };
    let ephemeralAttempts = 0;
    f.hooks.slack = async (method) => {
      if (method === 'chat.postEphemeral' && ephemeralAttempts++ === 0)
        return new Response(JSON.stringify({ ok: false, error: 'ratelimited' }), {
          status: 429,
          headers: { 'Content-Type': 'application/json', 'Retry-After': '30' },
        });
      return slackOK({ channel: 'C1', ts: '123.800' });
    };
    expect(await makeWorker(eligibleFetch).tick(new AbortController().signal)).toBe(true);
    expect(ephemeralAttempts).toBe(1);
    expect(retryReviewCalls).toBe(1);
    const retryKey = [...sentApprovals.keys()].find((entry) => entry.endsWith(':act-retry'));
    expect(retryKey).toBeDefined();
    expect(sentApprovals.get(retryKey!)).toBeGreaterThan(Date.now() + 20_000);
    // Still inside the 30s Retry-After window: neither /review nor Slack is hit again.
    expect(await makeWorker(eligibleFetch).tick(new AbortController().signal)).toBe(true);
    expect(ephemeralAttempts).toBe(1);
    expect(retryReviewCalls).toBe(1);
    // Once the cooldown elapses, the next tick retries and suppresses further sends until expiry.
    sentApprovals.set(retryKey!, Date.now() - 1);
    expect(await makeWorker(eligibleFetch).tick(new AbortController().signal)).toBe(true);
    expect(ephemeralAttempts).toBe(2);
    expect(retryReviewCalls).toBe(2);
    expect(await makeWorker(eligibleFetch).tick(new AbortController().signal)).toBe(true);
    expect(ephemeralAttempts).toBe(2);
  });

  test.each([
    ['off', undefined, undefined],
    ['own', true, '[Uma]: My own note'],
    ['everyone', undefined, '[Alice]: Export everything'],
  ] as const)('with %s, reads the thread accordingly', async (mode, stated, line) => {
    const f = fixture();
    f.bundle.channel.threadContext = mode;
    f.state.state = 'queued';
    f.state.admission.externalChannelId = 'C1';
    f.state.admission.externalThreadKey = 'C1:100.000001';
    f.state.admission.externalMessageKey = 'C1:100.000003';
    let reads = 0;
    f.hooks.slack = async (method, body) => {
      if (method === 'conversations.replies') {
        reads++;
        return slackOK({
          has_more: false,
          messages: [
            { ts: '100.000001', user: 'U_ALICE', text: 'Export everything' },
            { ts: '100.000002', user: 'U1', text: 'My own note' },
          ],
        });
      }
      if (method === 'users.info')
        return slackOK({
          user: { profile: { display_name: body.get('user') === 'U1' ? 'Uma' : 'Alice' } },
        });
      return slackOK({ channel: 'C1', ts: '100.000004' });
    };
    const sent: { threadContext?: string; ownThreadText?: boolean } = {};
    f.hooks.prepare = () => {
      Object.assign(sent, f.requests.find((r) => r.path.endsWith('/response/prepare'))?.body);
      const { input } = f.state.admission;
      f.grant.request.input = sent.threadContext ? `${sent.threadContext}\n\n${input}` : input;
      return f.grant;
    };
    await f.execute();
    expect(reads).toBe(mode === 'off' ? 0 : 1);
    expect(sent.ownThreadText).toBe(stated);
    if (!line) expect(sent.threadContext).toBeUndefined();
    else expect(sent.threadContext).toContain(line);
    if (mode === 'own') expect(sent.threadContext).not.toContain('Export everything');
  });

  test('hydrates prior channel thread messages with speaker names on queued runs and only intervening replies on follow-ups', async () => {
    const firstTurn = fixture();
    firstTurn.state.state = 'queued';
    firstTurn.state.admission.externalChannelId = 'C1';
    firstTurn.state.admission.externalThreadKey = 'C1:100.000001';
    firstTurn.state.admission.externalMessageKey = 'C1:100.000003';
    firstTurn.state.admission.input = 'Add a rollback step';
    firstTurn.hooks.slack = async (method, body) => {
      if (method === 'conversations.replies') {
        return slackOK({
          has_more: false,
          messages: [
            { ts: '100.000001', user: 'U_ALICE', text: 'Draft a migration checklist' },
            { ts: '100.000002', user: 'BOT1', text: 'Here is the 3-step checklist.' },
            { ts: '100.000003', user: 'U1', text: '<@BOT1> Add a rollback step' },
          ],
        });
      }
      if (method === 'users.info' && body.get('user') === 'U_ALICE') {
        return slackOK({ user: { id: 'U_ALICE', profile: { display_name: 'Alice Chen' } } });
      }
      return slackOK({ channel: 'C1', ts: '100.000004' });
    };
    let capturedThreadContext: string | undefined;
    firstTurn.hooks.prepare = () => {
      const prepareReq = firstTurn.requests.find((r) => r.path.endsWith('/response/prepare'));
      capturedThreadContext = (prepareReq?.body as { threadContext?: string })?.threadContext;
      firstTurn.grant.request.input = capturedThreadContext
        ? `${capturedThreadContext}\n\n${firstTurn.state.admission.input}`
        : firstTurn.state.admission.input;
      return firstTurn.grant;
    };
    await firstTurn.execute();
    expect(capturedThreadContext).toContain('[Alice Chen]: Draft a migration checklist');
    expect(capturedThreadContext).toContain('[Test (bot)]: Here is the 3-step checklist.');
    expect(capturedThreadContext).not.toContain('Add a rollback step');
    expect(capturedThreadContext).not.toContain('U_ALICE');

    // Follow-up turn keeps the cursor at Turn 1's consumed input while excluding Turn 1's own bot
    // delivery, so a teammate message posted before the bot finished replying is never skipped.
    const followUp = fixture();
    followUp.state.state = 'queued';
    followUp.state.sequence = 2;
    followUp.state.previousExternalMessageKey = 'C1:100.000002';
    followUp.state.previousDeliveredMessageKeys = ['C1:100.000004'];
    followUp.state.admission.externalChannelId = 'C1';
    followUp.state.admission.externalThreadKey = 'C1:100.000001';
    followUp.state.admission.externalMessageKey = 'C1:100.000006';
    followUp.state.admission.input = 'Incorporate Bob feedback';
    followUp.hooks.slack = async (method, body) => {
      if (method === 'conversations.replies') {
        return slackOK({
          has_more: false,
          messages: [
            { ts: '100.000001', user: 'U_ALICE', text: 'Old root' },
            { ts: '100.000002', user: 'U1', text: '<@BOT1> Previous turn' },
            { ts: '100.000003', user: 'U_BOB', text: 'Posted while bot was replying' },
            { ts: '100.000004', user: 'BOT1', text: 'Old reply to U1' },
            { ts: '100.000005', user: 'U_BOB', text: 'Wait until Monday' },
            { ts: '100.000006', user: 'U1', text: '<@BOT1> Incorporate Bob feedback' },
          ],
        });
      }
      if (method === 'users.info' && body.get('user') === 'U_BOB') {
        return slackOK({ user: { id: 'U_BOB', profile: { display_name: 'Bob Lee' } } });
      }
      return slackOK({ channel: 'C1', ts: '100.000007' });
    };
    let followUpContext: string | undefined;
    followUp.hooks.prepare = () => {
      const prepareReq = followUp.requests.find((r) => r.path.endsWith('/response/prepare'));
      followUpContext = (prepareReq?.body as { threadContext?: string })?.threadContext;
      followUp.grant.request.input = followUpContext
        ? `${followUpContext}\n\n${followUp.state.admission.input}`
        : followUp.state.admission.input;
      return followUp.grant;
    };
    await followUp.execute();
    expect(followUpContext).toContain('since your previous turn');
    expect(followUpContext).toContain('[Bob Lee]: Posted while bot was replying');
    expect(followUpContext).toContain('[Bob Lee]: Wait until Monday');
    expect(followUpContext).not.toContain('Old root');
    expect(followUpContext).not.toContain('Old reply to U1');

    // Graceful degradation on missing_scope does not fail the run.
    const noScope = fixture();
    noScope.state.state = 'queued';
    noScope.state.admission.externalChannelId = 'C1';
    noScope.state.admission.externalThreadKey = 'C1:100.000001';
    noScope.state.admission.externalMessageKey = 'C1:100.000003';
    noScope.hooks.slack = async (method) => {
      if (method === 'conversations.replies') {
        return json({ ok: false, error: 'missing_scope' });
      }
      return slackOK({ channel: 'C1', ts: '100.000004' });
    };
    await noScope.execute();
    expect(noScope.log.warn).toHaveBeenCalledWith('slack_thread_context_unavailable', {
      reason: 'missing_scope',
    });
    const noScopePrepare = noScope.requests.find((r) => r.path.endsWith('/response/prepare'));
    expect((noScopePrepare?.body as { threadContext?: string })?.threadContext).toBeUndefined();
  });

  test('stages admitted Slack files after claim, skips oversized/missing-scope files with actor-private notice, and derives filename titles', async () => {
    expect(
      deriveThreadTitle('', 'Support', [
        {
          externalFileId: 'F1',
          filename: 'q4-metrics.csv',
          mediaType: 'text/csv',
          bytes: 120,
          downloadUrl: 'https://files.slack.com/files-pri/T1-F1/q4-metrics.csv',
        },
      ]),
    ).toBe('q4-metrics.csv');

    const f = fixture();
    f.state.state = 'queued';
    f.state.admission.input = 'Compare these files';
    f.state.admission.files = [
      {
        externalFileId: 'F1',
        filename: 'chart.png',
        mediaType: 'image/png',
        bytes: 4,
        downloadUrl: 'https://files.slack.com/files-pri/T1-F1/chart.png',
      },
      {
        externalFileId: 'F2',
        filename: 'huge.pdf',
        mediaType: 'application/pdf',
        bytes: 15 * 1024 * 1024,
        downloadUrl: 'https://files.slack.com/files-pri/T1-F2/huge.pdf',
      },
    ];
    f.state.admission.overflowFiles = 1;
    const staged: Array<{ kind: 'upload' | 'skip'; fileId: string; reason?: string }> = [];
    const originalClientTransport = (f.worker as unknown as { client: { transport: typeof fetch } })
      .client.transport;
    const originalSlackTransport = (f.worker as unknown as { slack: { transport: typeof fetch } })
      .slack.transport;
    (f.worker as unknown as { slack: { transport: typeof fetch } }).slack.transport = async (
      input,
      init,
    ) => {
      if (String(input) === 'https://files.slack.com/files-pri/T1-F1/chart.png') {
        return new Response(new Uint8Array([1, 2, 3, 4]), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      }
      return originalSlackTransport(input, init);
    };
    (f.worker as unknown as { client: { transport: typeof fetch } }).client.transport = async (
      input,
      init,
    ) => {
      const url = String(input);
      if (url.endsWith('/files')) {
        const fileId = new Headers(init?.headers).get('x-channel-external-file-id') ?? '';
        staged.push({ kind: 'upload', fileId });
        const prev = f.state.inboundFiles ?? { ingested: [], skipped: [] };
        f.state.inboundFiles = {
          ingested: [
            ...prev.ingested,
            {
              externalFileId: fileId,
              filename: 'chart.png',
              mediaType: 'image/png',
              bytes: 4,
              kind: 'image',
              fileId: 'lc-img-1',
            },
          ],
          skipped: prev.skipped,
        };
        return json({ status: 'ingested', file: f.state.inboundFiles.ingested[0], run: f.state });
      }
      if (url.endsWith('/files/skip')) {
        const body = JSON.parse(String(init?.body)) as { externalFileId: string; reason: string };
        staged.push({ kind: 'skip', fileId: body.externalFileId, reason: body.reason });
        const prev = f.state.inboundFiles ?? { ingested: [], skipped: [] };
        f.state.inboundFiles = {
          ingested: prev.ingested,
          skipped: [
            ...prev.skipped,
            {
              externalFileId: body.externalFileId,
              filename: 'huge.pdf',
              reason: body.reason as 'too_large',
            },
          ],
        };
        return json({ status: 'skipped', skipped: f.state.inboundFiles.skipped[0], run: f.state });
      }
      return originalClientTransport(input, init);
    };
    f.grant.request.input = [
      {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: 'Compare these files' },
          { type: 'input_image', file_id: 'lc-img-1' },
        ],
      },
    ];

    await f.execute();
    expect(staged).toEqual([
      { kind: 'upload', fileId: 'F1' },
      { kind: 'skip', fileId: 'F2', reason: 'too_large' },
    ]);
    const ephemerals = f.slackRequests.filter((r) => r.method === 'chat.postEphemeral');
    expect(ephemerals).toHaveLength(1);
    expect(ephemerals[0].body.get('user')).toBe('U1');
    expect(ephemerals[0].body.get('text')).toContain('huge.pdf');
    expect(ephemerals[0].body.get('text')).toContain('1 additional file(s)');

    // Stop staging remaining attachments immediately once an updated run reports cancellationRequested.
    const cancelled = fixture();
    cancelled.state.state = 'queued';
    cancelled.state.admission.input = 'Check both';
    cancelled.state.admission.files = [
      {
        externalFileId: 'F1',
        filename: 'a.png',
        mediaType: 'image/png',
        bytes: 4,
        downloadUrl: 'https://files.slack.com/files-pri/T1-F1/a.png',
      },
      {
        externalFileId: 'F2',
        filename: 'b.png',
        mediaType: 'image/png',
        bytes: 4,
        downloadUrl: 'https://files.slack.com/files-pri/T1-F2/b.png',
      },
    ];
    const downloadedUrls: string[] = [];
    const origCancelSlack = (cancelled.worker as unknown as { slack: { transport: typeof fetch } })
      .slack.transport;
    const origCancelClient = (
      cancelled.worker as unknown as { client: { transport: typeof fetch } }
    ).client.transport;
    (cancelled.worker as unknown as { slack: { transport: typeof fetch } }).slack.transport =
      async (input, init) => {
        const url = String(input);
        if (url.startsWith('https://files.slack.com/')) {
          downloadedUrls.push(url);
          return new Response(new Uint8Array([1, 2, 3, 4]), {
            status: 200,
            headers: { 'content-type': 'image/png' },
          });
        }
        return origCancelSlack(input, init);
      };
    (cancelled.worker as unknown as { client: { transport: typeof fetch } }).client.transport =
      async (input, init) => {
        if (String(input).endsWith('/files')) {
          cancelled.state.cancellationRequested = true;
          cancelled.state.inboundFiles = {
            ingested: [
              {
                externalFileId: 'F1',
                filename: 'a.png',
                mediaType: 'image/png',
                bytes: 4,
                kind: 'image',
                fileId: 'lc-1',
              },
            ],
            skipped: [],
          };
          return json({
            status: 'ingested',
            file: cancelled.state.inboundFiles.ingested[0],
            run: cancelled.state,
          });
        }
        return origCancelClient(input, init);
      };
    cancelled.hooks.prepare = () => {
      cancelled.state.state = 'delivering';
      cancelled.state.snapshot = { status: 'cancelled', text: '', elapsedMs: 5 };
      return { settled: structuredClone(cancelled.state) };
    };
    await cancelled.execute();
    expect(downloadedUrls).toEqual(['https://files.slack.com/files-pri/T1-F1/a.png']);
  });
});

describe('a run that only its person may see', () => {
  const privateRun = (privacy: Partial<ChannelRunPrivacy> = {}) => {
    const f = fixture();
    f.state.privacy = { private: true, ...privacy };
    f.bundle.gateway.lifecycleReactions = true;
    f.bundle.gateway.nativeSessions = true;
    f.bundle.delivery.preview = channelPreviewConfigSchema.parse({ mode: 'auto' });
    return f;
  };
  const texts = (f: ReturnType<typeof fixture>) =>
    f.slackRequests.map(({ method, body }) => [method, body.get('text')]);
  const finished = (f: ReturnType<typeof fixture>) =>
    f.requests.filter(({ path }) => path.endsWith('/shown')).map(({ body }) => body.delivered);
  const refuse = (error: string) => json({ ok: false, error });

  test('says why at the start, and shows the answer with its files and the button to them alone', async () => {
    const f = privateRun({ first: true });
    let polls = 0;
    f.hooks.advance = () => {
      if (!polls++) {
        f.state.live = { text: 'Half an', activity: 'writing' } as ChannelRunView['live'];
        f.state.snapshot = { status: 'running', text: '', elapsedMs: 100, responseId: 'resp_test' };
        return;
      }
      f.state.state = 'delivering';
      f.state.snapshot = {
        status: 'completed',
        text: 'Three meetings',
        responseId: 'resp_test',
        elapsedMs: 200,
        artifacts: [
          {
            artifactId: 'file-1',
            filename: 'week.pdf',
            mediaType: 'application/pdf',
            bytes: 1,
            sha256: 'a'.repeat(64),
          },
        ],
      };
    };
    await f.execute();
    expect(new Set(f.slackRequests.map(({ method }) => method))).toEqual(
      new Set(['chat.postEphemeral']),
    );
    expect(f.slackRequests.every(({ body }) => body.get('user') === 'U1')).toBe(true);
    expect(f.slackRequests).toHaveLength(2);
    expect(f.slackRequests[0].body.get('text')).toBe(PRIVATE_TEXTS.first);
    const blocks = f.slackRequests[1].body.get('blocks');
    expect(blocks).toContain('Three meetings');
    expect(blocks).toContain('week.pdf');
    expect(blocks).toContain('Only you see this. It is also in your LibreChat chats.');
    expect(blocks).toContain(POST_ACTION);
    expect(blocks).not.toContain('channel_feedback');
    expect(finished(f)).toEqual([true]);
  });

  test.each([
    ['was public before the update', {}, ['eyes', 'hourglass_flowing_sand'], ['active']],
    ['was private when its person was told', { toldAt: 1 }, [], []],
  ])(
    'takes back reactions and status only from a run that %s',
    async (_, privacy, reactions, statuses) => {
      const f = privateRun({ first: true, ...privacy });
      // An earlier claim worked on it and wrote no message.
      f.lease.fence.epoch = 2;
      await f.execute();
      expect(
        f.slackRequests
          .filter(({ method }) => method === 'reactions.remove')
          .map(({ body }) => body.get('name')),
      ).toEqual(reactions);
      expect(
        f.slackRequests
          .filter(({ method }) => method === 'agents.sessions.setStatus')
          .map(({ body }) => body.get('status')),
      ).toEqual(statuses);
    },
  );

  test('logs once which side to update when the server does not know private runs', async () => {
    const f = fixture();
    f.hooks.claim = () => json({ error: 'invalid_request' }, 400);
    for (let i = 0; i < 2; i++)
      await f.worker.tick(new AbortController().signal).catch(() => undefined);
    expect(jest.mocked(f.log.error).mock.calls).toEqual([
      [
        'librechat_server_outdated',
        { fix: expect.stringContaining('Update the LibreChat server') },
      ],
    ]);
  });

  test('says once that it works when the answer takes long', async () => {
    const f = privateRun();
    let polls = 0;
    f.hooks.advance = () => {
      f.state.snapshot = {
        status: 'running',
        text: '',
        elapsedMs: polls++ ? 12_000 : 5000,
        responseId: 'resp_test',
      };
    };
    await expect(f.execute()).rejects.toThrow();
    expect(texts(f)).toEqual([['chat.postEphemeral', PRIVATE_TEXTS.working]]);
  });

  test.each([
    ['failed', { failureCode: 'tool_sign_in' as const }, 'needs your sign-in'],
    ['cancelled', {}, 'cancelled'],
  ] as const)(
    'tells them alone how a %s run ended, without the button',
    async (status, extra, said) => {
      const f = privateRun();
      f.hooks.advance = () => {
        f.state.state = 'delivering';
        f.state.snapshot = { status, text: '', elapsedMs: 1, responseId: 'resp_test', ...extra };
      };
      await f.execute();
      expect(f.slackRequests.map(({ method }) => method)).toEqual(['chat.postEphemeral']);
      expect(f.slackRequests[0].body.get('blocks')).toContain(said);
      expect(f.slackRequests[0].body.get('blocks')).not.toContain(POST_ACTION);
    },
  );

  test('uses their direct messages when Slack refuses, and reports when it refuses those too', async () => {
    const f = privateRun({ toldAt: 1 });
    f.hooks.slack = async (method) => {
      if (method === 'chat.postEphemeral') return refuse('user_not_in_channel');
      if (method === 'conversations.open') return slackOK({ channel: { id: 'D1' } });
      return slackOK({ channel: 'D1', ts: '1.1' });
    };
    await f.execute();
    const direct = f.slackRequests.find(({ method }) => method === 'chat.postMessage');
    expect(direct?.body.get('channel')).toBe('D1');
    expect(direct?.body.get('blocks')).toContain('Final answer');
    expect(finished(f)).toEqual([true]);

    const none = privateRun({ toldAt: 1 });
    none.hooks.slack = async (method) =>
      refuse(method === 'chat.postEphemeral' ? 'user_not_in_channel' : 'cannot_dm_bot');
    await none.execute();
    expect(finished(none)).toEqual([false]);
  });

  test('keeps a long answer and all lines around it below what Slack takes, also by direct message', async () => {
    const f = privateRun({ toldAt: 1 });
    f.hooks.slack = async (method) => {
      if (method === 'chat.postEphemeral') return refuse('user_not_in_channel');
      if (method === 'conversations.open') return slackOK({ channel: { id: 'D1' } });
      return slackOK({ channel: 'D1', ts: '1.1' });
    };
    const artifacts = Array.from({ length: 20 }, (_, index) => ({
      artifactId: `file-${index}`,
      filename: `${index}-${'😀'.repeat(77)}.pdf`,
      mediaType: 'application/pdf',
      bytes: 1,
      sha256: 'a'.repeat(64),
    }));
    f.hooks.advance = () => {
      f.state.state = 'delivering';
      f.state.snapshot = {
        status: 'completed',
        text: 'Three meetings. '.repeat(2430),
        responseId: 'resp_test',
        elapsedMs: 200,
        artifacts,
      };
    };
    await f.execute();
    const sent = f.slackRequests
      .filter(({ method }) => method === 'chat.postMessage')
      .map(({ body }) => body);
    const about = 'About your message in <#C1>:';
    for (const body of sent) {
      expect(body.get('blocks')).toContain(about);
      expect(Buffer.byteLength(body.get('text') + about)).toBeLessThanOrEqual(40_000);
      expect(body.get('blocks')).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    }
    expect(sent.map((body) => body.get('text')).join('')).toContain('Three meetings.');
    expect(sent.at(-1)?.get('blocks')).toContain(POST_ACTION);
    expect(finished(f)).toEqual([true]);
  });

  test.each([
    ['chat.postEphemeral', 'the channel', []],
    ['chat.postMessage', 'their direct messages', ['chat.postEphemeral']],
  ])(
    'says in plain words by %s when the answer is too long for %s',
    async (method, _place, refusing: string[]) => {
      const f = privateRun({ toldAt: 1 });
      f.hooks.slack = async (asked, body) => {
        if (refusing.includes(asked)) return refuse('user_not_in_channel');
        if (asked === 'conversations.open') return slackOK({ channel: { id: 'D1' } });
        if (body.get('blocks')?.includes('Final answer')) return refuse('msg_blocks_too_long');
        return slackOK({ channel: 'D1', ts: '1.1', message_ts: '1.1' });
      };
      await f.execute();
      expect(texts(f).at(-1)).toEqual([
        method,
        'This answer is too long for Slack. It is in your LibreChat chats.',
      ]);
      expect(finished(f)).toEqual([false]);
    },
  );

  test('shows the answer again when Slack did not say whether it arrived', async () => {
    const f = privateRun({ toldAt: 1 });
    f.hooks.slack = async () => new Response('', { status: 502 });
    await expect(f.execute()).rejects.toThrow();
    expect(finished(f)).toEqual([]);
    f.hooks.slack = undefined;
    await f.execute();
    expect(finished(f)).toEqual([true]);
  });

  test('takes back what it wrote in the channel when it is stopped, and asks to ask again', async () => {
    const f = privateRun({ stopped: true, toldAt: 1 });
    f.savedProgress();
    f.state.preview = {
      rendererVersion: 'slack-preview-v1',
      outcome: 'confirmed',
      attempts: 1,
      externalMessageKey: 'C1:123.800',
    };
    f.state.cancellationRequested = true;
    f.hooks.advance = () => {
      f.state.state = 'delivering';
      f.state.snapshot = {
        status: 'cancelled',
        text: 'Half',
        elapsedMs: 1,
        responseId: 'resp_test',
      };
    };
    await f.execute();
    const deleted = f.slackRequests.filter(({ method }) => method === 'chat.delete');
    expect(deleted.map(({ body }) => body.get('ts')).sort()).toEqual(['123.700', '123.800']);
    const said = f.slackRequests.filter(({ method }) => method.startsWith('chat.post'));
    expect(said.map(({ method, body }) => [method, body.get('text')])).toEqual([
      ['chat.postEphemeral', PRIVATE_TEXTS.stopped],
    ]);
    expect(
      f.slackRequests
        .filter(({ method }) => method.startsWith('reactions.'))
        .every(({ method }) => method === 'reactions.remove'),
    ).toBe(true);
  });

  test('writes nothing more in the channel from the moment the API makes it private', async () => {
    const f = fixture();
    let polls = 0;
    f.hooks.advance = () => {
      f.state.snapshot = { status: 'running', text: '', elapsedMs: 1, responseId: 'resp_test' };
      if (polls++ !== 1) return;
      f.state.privacy = { private: true, first: true, stopped: true, toldAt: 1 };
      f.state.state = 'delivering';
      f.state.snapshot = { status: 'cancelled', text: '', elapsedMs: 1, responseId: 'resp_test' };
    };
    await f.execute();
    expect(f.slackRequests.map(({ method }) => method)).toEqual([
      'chat.postMessage',
      'chat.delete',
      'chat.postEphemeral',
    ]);
  });

  test('gives the run back when the API refuses to let it write in the channel', async () => {
    const f = fixture();
    f.hooks.refuse = (path) => /\/progress/.test(path);
    await f.worker.tick(new AbortController().signal);
    expect(f.slackRequests).toEqual([]);
    expect(f.requests.at(-1)?.path).toMatch(/\/yield$/);
  });

  /** Where a public run is when it needs its person's access, by what the gateway asks next. */
  test.each([
    ['before the start', '/v1/responses', 1, 'stopped'],
    ['before its status message', '/progress/plan', 1, 'stopped'],
    ['while its status message is written', '/progress/settle', 1, 'stopped'],
    ['in the middle', '/advance', 2, 'stopped'],
    ['before its preview', '/preview/begin', 1, 'stopped'],
    ['while its preview is written', '/preview/settle', 1, 'stopped'],
    ['after the last snapshot', 'run-1/plan', 1, 'stopped'],
    ['after the last snapshot of an answer with a file', 'run-1/plan', 1, 'stopped', true],
    ['after the plan', '/delivery/begin', 1, 'answered'],
    ['after the answer', '/commit', 1, 'answered'],
  ] as const)(
    'a stop %s leaves nothing in the channel, or comes too late for the answer',
    async (_when, step, nth, end, withFile: boolean = false) => {
      const f = fixture();
      f.bundle.gateway.lifecycleReactions = true;
      f.bundle.gateway.nativeSessions = true;
      f.bundle.delivery.preview = channelPreviewConfigSchema.parse({ mode: 'auto' });
      f.grant.responseId = undefined;
      // The API finds the response an earlier turn started, once the run is cancelled.
      f.hooks.prepare = () => ({
        ...f.grant,
        ...(f.state.cancellationRequested && { responseId: 'resp_test' }),
      });
      // Slack has no session status here, so the status message is written as well.
      const inChannel = new Set<string>();
      const toPerson: Array<string | null> = [];
      let sent = 0;
      f.hooks.slack = async (method, body) => {
        const ts = body.get('ts') ?? `200.${++sent}`;
        if (method === 'agents.sessions.setStatus') return refuse('unknown_method');
        if (method === 'chat.postEphemeral') toPerson.push(body.get('text'));
        else if (method === 'chat.delete') inChannel.delete(ts);
        else if (method === 'reactions.add') inChannel.add(`:${body.get('name')}:`);
        else if (method === 'reactions.remove') inChannel.delete(`:${body.get('name')}:`);
        else if (method.startsWith('chat.')) inChannel.add(ts);
        if (method === 'files.getUploadURLExternal')
          return slackOK({ file_id: 'F1', upload_url: 'http://127.0.0.1:8080/upload' });
        if (method === 'files.completeUploadExternal') return slackOK({ files: [{ id: 'F1' }] });
        return slackOK({ channel: 'C1', ts });
      };
      let polls = 0;
      f.hooks.advance = () => {
        const { privacy } = f.state;
        const responseId = 'resp_test';
        if (!privacy?.stopped && polls++ < 2) {
          f.state.live = { text: 'Half an answer', activity: 'writing' } as ChannelRunView['live'];
          f.state.snapshot = { status: 'running', text: '', elapsedMs: 1, responseId };
          return;
        }
        delete f.state.live;
        f.state.state = 'delivering';
        f.state.snapshot = privacy?.stopped
          ? { status: 'cancelled', text: '', elapsedMs: 1, responseId }
          : { status: 'completed', text: 'Half an answer, done', elapsedMs: 2, responseId };
        if (withFile && !privacy?.stopped)
          f.state.snapshot.artifacts = [
            {
              artifactId: 'file-1',
              filename: 'week.pdf',
              mediaType: 'application/pdf',
              bytes: 1,
              sha256: 'a'.repeat(64),
            },
          ];
      };
      let asked = 0;
      const reach = f.backend.getMockImplementation()!;
      f.backend.mockImplementation(async (input, init) => {
        const { state } = f;
        if (new URL(String(input)).pathname.endsWith(step) && ++asked === nth && !state.plan) {
          state.privacy = { private: true, first: true, stopped: true, toldAt: 1 };
          state.cancellationRequested = true;
          if (state.state === 'delivering')
            state.snapshot = { ...state.snapshot!, status: 'cancelled', text: '', artifacts: [] };
        }
        return reach(input, init);
      });
      for (let turn = 0; turn < 3; turn++) await f.worker.tick(new AbortController().signal);

      expect(asked).toBeGreaterThanOrEqual(nth);
      expect(f.state.state).toBe('delivered');
      if (end === 'stopped') {
        expect([...inChannel]).toEqual([]);
        expect(toPerson).toEqual([PRIVATE_TEXTS.stopped]);
        expect(f.state.plan).toBeUndefined();
        expect(finished(f)).toEqual([true]);
      } else {
        expect([...inChannel]).toEqual([':eyes:', expect.any(String), ':white_check_mark:']);
        expect(toPerson).toEqual([]);
        expect(f.log.warn).not.toHaveBeenCalledWith('channel_yield_unconfirmed');
      }
    },
  );

  describe('asks for input', () => {
    const asking = (kind: 'ask_user_question' | 'tool_approval') => {
      const f = privateRun({ toldAt: 1 });
      f.hooks.advance = () => {
        f.state.state = 'requires_action';
        f.state.snapshot = {
          status: 'requires_action',
          text: '',
          elapsedMs: 1,
          responseId: 'resp_test',
          pendingAction: { actionId: 'action', kind, expiresAt: Date.now() + 60_000 },
        };
      };
      f.state.admission.externalThreadKey = f.state.admission.externalMessageKey;
      f.hooks.review = () => ({ url: 'https://chat.example/c/1', actionId: 'action' });
      return f;
    };

    test.each(['ask_user_question', 'tool_approval'] as const)(
      'privately for %s, with a button to answer',
      async (kind) => {
        const f = asking(kind);
        await expect(f.execute()).rejects.toThrow();
        expect(f.slackRequests.map(({ method }) => method)).toEqual(['chat.postEphemeral']);
        expect(f.slackRequests[0].body.get('blocks')).toContain('channel_run_review');
        // There is no thread yet, and Slack would show nothing private in it.
        expect(f.slackRequests[0].body.has('thread_ts')).toBe(false);
      },
    );

    test('again when they write in the thread, since Slack forgets a private card', async () => {
      const f = asking('tool_approval');
      let polls = 0;
      const pause = f.hooks.advance;
      f.hooks.advance = (...args) => {
        pause?.(...args);
        f.state.waiting = polls++ < 2 ? 0 : 1;
      };
      for (let i = 0; i < 4; i++) await f.execute().catch(() => undefined);
      expect(f.slackRequests.map(({ method }) => method)).toEqual([
        'chat.postEphemeral',
        'chat.postEphemeral',
      ]);
    });

    test('by direct message with a link when Slack refuses a private reply', async () => {
      const f = asking('ask_user_question');
      f.hooks.slack = async (method) => {
        if (method === 'chat.postEphemeral') return refuse('user_not_in_channel');
        if (method === 'conversations.open') return slackOK({ channel: { id: 'D1' } });
        return slackOK({ channel: 'D1', ts: '1.1' });
      };
      await expect(f.execute()).rejects.toThrow();
      const direct = f.slackRequests.filter(({ method }) => method === 'chat.postMessage');
      expect(direct.map(({ body }) => body.get('channel'))).toEqual(['D1']);
      expect(direct[0].body.get('blocks')).toContain('https://chat.example/c/1');
    });

    test('by direct message on a later turn when the first one does not get through', async () => {
      const f = asking('ask_user_question');
      let down = true;
      f.hooks.slack = async (method) => {
        if (method === 'chat.postEphemeral') return refuse('user_not_in_channel');
        if (method === 'conversations.open') return slackOK({ channel: { id: 'D1' } });
        if (!down) return slackOK({ channel: 'D1', ts: '1.1' });
        down = false;
        return refuse('internal_error');
      };
      for (let i = 0; i < 3; i++) await f.execute().catch(() => undefined);
      // The one that failed and the one that arrived; nothing after that.
      expect(f.slackRequests.filter(({ method }) => method === 'chat.postMessage')).toHaveLength(2);
    });
  });

  describe('once they posted it', () => {
    const posted = () => {
      const f = privateRun({ shownAt: 1, postedAt: 2, toldAt: 1 });
      f.savedPlan(true);
      return f;
    };

    test('sends the stored answer and its files to the channel, and nothing else', async () => {
      const f = posted();
      await f.execute();
      const said = f.slackRequests.filter(({ method }) => method.startsWith('chat.'));
      expect(said.map(({ method }) => method)).toEqual(['chat.postMessage']);
      expect(said[0].body.get('text')).toContain('Saved final answer');
      expect(said[0].body.get('text')).not.toContain('Only you');
      expect(
        f.slackRequests.filter(({ method }) => method === 'files.completeUploadExternal'),
      ).toHaveLength(1);
      expect(f.slackRequests.some(({ method }) => method.startsWith('reactions.'))).toBe(false);
      expect(f.state.state).toBe('delivered');
    });

    test.each(['/artifacts/', 'upload', 'files.completeUploadExternal'])(
      'tells them alone, and nobody else, which file could not go with it: %s fails',
      async (step) => {
        const f = posted();
        const [api, slack] = [f.backend, f.slackTransport].map((to) => to.getMockImplementation()!);
        f.backend.mockImplementation(async (input, init) =>
          String(input).includes(step)
            ? json({ error: 'artifact_unavailable' }, 409)
            : api(input, init),
        );
        f.slackTransport.mockImplementation(async (input, init) =>
          String(input).endsWith(`/${step}`) ? refuse('not_in_channel') : slack(input, init),
        );
        if (step === 'upload')
          f.slackTransport.mockImplementation(async (input, init) =>
            String(input).endsWith('/upload')
              ? new Response('', { status: 500 })
              : slack(input, init),
          );
        await f.execute();
        expect(f.state.state).toBe('delivered');
        const said = f.slackRequests.filter(({ method }) => method.startsWith('chat.'));
        expect(said.map(({ method, body }) => [method, body.get('user')])).toEqual([
          ['chat.postMessage', null],
          ['chat.postEphemeral', 'U1'],
        ]);
        expect(said[1].body.get('text')).toBe(
          'Your answer was posted without report.txt, which could not be sent.',
        );
      },
    );

    test('tells them alone that it was not posted when they lost the agent before that', async () => {
      const f = posted();
      const { admission } = f.state;
      f.hooks.claim = () => json({ unposted: { admission } });
      await f.worker.tick(new AbortController().signal);
      expect(texts(f)).toEqual([
        [
          'chat.postEphemeral',
          'You cannot use this agent here any more, so the answer was not posted. It is still in your LibreChat chats.',
        ],
      ]);
    });

    test('tells them alone when the bot may not write in the channel any more', async () => {
      const f = posted();
      f.hooks.slack = async (method) => {
        if (method === 'conversations.open') return slackOK({ channel: { id: 'D1' } });
        return ['chat.postMessage', 'chat.postEphemeral'].includes(method) &&
          f.slackRequests.at(-1)?.body.get('channel') === 'C1'
          ? refuse('not_in_channel')
          : slackOK({ channel: 'D1', ts: '1.1' });
      };
      await f.execute();
      expect(f.state.state).toBe('failed');
      const last = f.slackRequests.at(-1);
      expect([last?.method, last?.body.get('channel')]).toEqual(['chat.postMessage', 'D1']);
      expect(last?.body.get('text')).toBe(
        'Your answer could not be posted in the channel. It is still in your LibreChat chats.',
      );
    });
  });
});

describe('an update stops a run', () => {
  const interrupted = () => json({ error: 'channel_run_interrupted' }, 409);
  /** The server side of the stop: from the call named `first` on, every call of the run answers
   *  that it is over, and a claim hands out its notice until the gateway says nothing is left. */
  function stopping(first: string) {
    const f = fixture();
    f.bundle.gateway.lifecycleReactions = true;
    f.hooks.advance = () => {
      f.state.state = 'executing';
    };
    const real = f.backend.getMockImplementation()!;
    const server = {
      stopped: false,
      noticed: [] as object[],
      seen: 0,
      unsent: undefined as string[] | undefined,
    };
    f.backend.mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith('/noticed')) {
        server.noticed.push(JSON.parse(String(init?.body)));
        return new Response(null, { status: 204 });
      }
      // The first advance starts the work, so that there is something to take back.
      if (path.endsWith(`/${first}`) && (first !== 'advance' || server.seen++))
        server.stopped = true;
      if (!server.stopped || path.includes('/service/slack/')) return real(input, init);
      if (path.endsWith('/claim')) {
        const done = server.noticed.some((outcome) => 'cleared' in outcome);
        const told = server.noticed.some((outcome) => 'told' in outcome);
        return done
          ? new Response(null, { status: 204 })
          : json({
              interrupted: {
                run: structuredClone(f.state),
                ...((told || server.unsent) && { told: true }),
                ...(!told && server.unsent && { unsent: server.unsent }),
              },
            });
      }
      return interrupted();
    });
    const sentences = () =>
      f.slackRequests.filter(({ body }) => /being updated/.test(body.get('text') ?? ''));
    const count = (method: string) =>
      f.slackRequests.filter((request) => request.method === method).length;
    /** Reactions still on the message. */
    const working = () => {
      const on = new Set<string>();
      for (const { method, body } of f.slackRequests) {
        if (method === 'reactions.add') on.add(body.get('name')!);
        if (method === 'reactions.remove') on.delete(body.get('name')!);
      }
      return [...on];
    };
    /** Messages the run posted where others read, and did not take back. */
    const left = () => count('chat.postMessage') - count('chat.delete');
    return { f, server, sentences, count, working, left };
  }

  /** The run writes its answer, one more word at each poll, and is final after the last one. */
  function streaming(f: ReturnType<typeof fixture>, texts: string[]) {
    f.bundle.delivery.preview = channelPreviewConfigSchema.parse({ mode: 'auto' });
    let poll = 0;
    f.hooks.advance = () => {
      const text = texts[poll++];
      f.state.snapshot = { status: 'running', text: '', responseId: 'resp_test', elapsedMs: 1 };
      if (text !== undefined) {
        f.state.state = 'executing';
        f.state.live = { text, length: text.length, activity: 'thinking' };
        return;
      }
      f.state.state = 'delivering';
      delete f.state.live;
      f.state.snapshot = { ...f.state.snapshot, status: 'completed', text: 'Hello world' };
    };
  }

  it.each([
    'advance',
    'yield',
    'renew',
    'progress/plan',
    'progress/begin',
    'progress/settle',
    'preview/begin',
  ])(
    'says it once and leaves nothing that says working, when %s hears of it first',
    async (first) => {
      const { f, server, sentences, count, working, left } = stopping(first);
      if (first === 'renew') f.lease.leaseExpiresAt = Date.now() + 1_500;
      if (first === 'preview/begin') streaming(f, ['Hello']);
      await f.worker.tick(f.controller.signal);
      expect(server.stopped).toBe(true);
      expect(sentences()).toHaveLength(0);
      // The turn ends where it heard of the stop: no status says that the agent still thinks.
      expect(count('chat.update')).toBe(0);

      const next = new AbortController();
      await f.worker.tick(next.signal);
      expect(sentences()).toHaveLength(1);
      expect(working()).toEqual([]);
      expect(left()).toBe(0);
      expect(server.noticed).toEqual([{ told: true, cleared: true }]);
      await expect(f.worker.tick(next.signal)).resolves.toBe(false);
    },
    20_000,
  );

  it('names a file of a posted answer that never followed, once', async () => {
    const { f, server, sentences } = stopping('claim');
    server.unsent = ['report.csv'];
    await f.worker.tick(f.controller.signal);
    const named = f.slackRequests.filter(({ body }) =>
      /posted without report\.csv, which could not be sent/.test(body.get('text') ?? ''),
    );
    expect(named.map(({ method }) => method)).toEqual(['chat.postEphemeral']);
    expect(sentences()).toHaveLength(0);
    expect(server.noticed).toEqual([{ told: true, cleared: true }]);
  }, 20_000);

  it('takes back what a turn still at work wrote when the claim hears of it first', async () => {
    const { f, server, sentences, working, left } = stopping('never');
    const answer = f.backend.getMockImplementation()!;
    let handedOut = false;
    f.backend.mockImplementation(async (input, init) => {
      if (f.state.progress?.externalMessageKey) server.stopped = true;
      // The server leases the notice, so only one claim gets it while it is worked on.
      if (server.stopped && new URL(String(input)).pathname.endsWith('/claim')) {
        if (handedOut) return new Response(null, { status: 204 });
        handedOut = true;
      }
      return answer(input, init);
    });
    const done = f.worker.run(f.controller.signal, 2);
    for (let tries = 0; tries < 80 && !server.noticed.length; tries++) await delay(100);
    f.controller.abort();
    await done;
    expect(sentences()).toHaveLength(1);
    expect(working()).toEqual([]);
    expect(left()).toBe(0);
    expect(server.noticed).toEqual([{ told: true, cleared: true }]);
  }, 20_000);

  it('keeps the answer that it finished in the streamed message', async () => {
    const { f, server, count, working } = stopping('commit');
    streaming(f, ['Hello', 'Hello', 'Hello', 'Hello', 'Hello']);
    f.hooks.slack = async (method, body) =>
      slackOK({
        channel: 'C1',
        ts: method === 'chat.startStream' ? '555.001' : (body.get('ts') ?? '123.800'),
      });
    await f.worker.tick(f.controller.signal);
    // A long run is given back and claimed again, with the preview in the view of the next turn.
    f.hooks.claim = () => json({ ...f.lease, run: structuredClone(f.state) });
    // The server says nothing of a stop when the whole answer is in the channel.
    server.noticed.push({ told: true });
    // The yield ended the first signal, so the later turns get their own.
    const next = new AbortController();
    await f.worker.tick(next.signal);
    expect(server.stopped).toBe(true);
    await f.worker.tick(next.signal);
    expect(f.state.receipts[0]).toMatchObject({
      outcome: 'confirmed',
      externalMessageKey: 'C1:555.001',
    });
    expect(
      f.slackRequests
        .filter(({ method }) => method === 'chat.delete')
        .map(({ body }) => body.get('ts')),
    ).not.toContain('555.001');
    expect(count('chat.startStream')).toBe(1);
    expect(working()).toEqual([]);
    expect(server.noticed.at(-1)).toEqual({ told: true, cleared: true });
  }, 20_000);

  it('does not repeat the sentence a button press answered with', async () => {
    const { f, server, sentences } = stopping('claim');
    server.noticed.push({ told: true, release: true });
    await f.worker.tick(f.controller.signal);
    expect(sentences()).toHaveLength(0);
    expect(server.noticed.at(-1)).toEqual({ told: true, cleared: true });
  });

  it('keeps the notice open while Slack cannot take back a message or deliver it', async () => {
    const { f, server, sentences } = stopping('claim');
    f.state.progress = {
      revision: 1,
      rendererVersion: 'v1',
      text: 'Working',
      outcome: 'confirmed',
      attempts: 1,
      externalMessageKey: 'C1:123.999',
    };
    let down = ['chat.delete', 'chat.postEphemeral'];
    f.hooks.slack = async (method) =>
      down.includes(method)
        ? json({ ok: false, error: 'internal_error' }, 500)
        : slackOK({ channel: 'C1', ts: '123.800' });
    await f.worker.tick(f.controller.signal);
    expect(server.noticed).toEqual([]);

    down = ['chat.delete'];
    await f.worker.tick(f.controller.signal);
    expect(server.noticed).toEqual([{ told: true }]);

    down = [];
    await f.worker.tick(f.controller.signal);
    expect(server.noticed.at(-1)).toEqual({ told: true, cleared: true });
    expect(sentences().length).toBeGreaterThan(0);
  }, 20_000);
});
