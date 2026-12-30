import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Response } from 'express';
import type { GenerationJob, SubscribeWithResumeResult } from '~/types/stream';
import type { SseStreamTelemetry } from '~/telemetry/stream';
import type { ServerRequest } from '~/types';
import {
  activateReplay,
  attachReplayStream,
  createReplayWriter,
  closeReconnectableStream,
} from './replay';
import { InMemoryEventTransport } from './implementations/InMemoryEventTransport';
import { InMemoryJobStore } from './implementations/InMemoryJobStore';
import { GenerationJobManagerClass } from './GenerationJobManager';
import { SSE_KEEPALIVE_FRAME } from './keepalive';

describe('stream replay helpers', () => {
  test('closeReconnectableStream finishes a flushed chunked response cleanly without resetting the socket', async () => {
    const server = http.createServer((_req, res) => {
      res.setHeader('Content-Encoding', 'identity');
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders();
      closeReconnectableStream(res);
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;

    try {
      const response = await new Promise<{
        statusCode?: number;
        complete: boolean;
        body: string;
      }>((resolve, reject) => {
        const req = http.get({ host: '127.0.0.1', port }, (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            body += chunk;
          });
          res.on('aborted', () => reject(new Error('response aborted prematurely')));
          res.on('error', reject);
          res.on('end', () => {
            resolve({ statusCode: res.statusCode, complete: res.complete, body });
          });
        });
        req.on('error', reject);
      });

      expect(response.statusCode).toBe(200);
      expect(response.complete).toBe(true);
      expect(response.body).toBe(SSE_KEEPALIVE_FRAME);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  describe('a client that stops reading', () => {
    const MB = 1024 * 1024;
    const delta = { event: 'on_message_delta', data: { text: 'x'.repeat(10 * 1024) } };
    let server: http.Server;
    let client: http.IncomingMessage;
    let res: http.ServerResponse;
    let write: ReturnType<typeof createReplayWriter>;

    beforeEach(async () => {
      server = http.createServer((req, response) => {
        res = response;
        const job = { metadata: { userId: 'user-1' } } as unknown as GenerationJob;
        const telemetry = { recordWrite: () => undefined } as unknown as SseStreamTelemetry;
        write = createReplayWriter(
          req as unknown as ServerRequest,
          response as unknown as Response,
          job,
          telemetry,
          2,
        );
        response.flushHeaders();
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as AddressInfo;
      client = await new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port }, resolve).on('error', reject);
      });
      client.pause();
    });

    afterEach(async () => {
      client.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    test('gets what is queued and a clean end instead of an ever larger queue', async () => {
      let written = 0;
      while (written < 3000 && write(delta)) written += 1;

      expect(written).toBeLessThan(3000);
      expect(res.writableLength).toBeLessThan(5 * MB);
      expect(write(delta)).toBe(false);

      let body = '';
      client.setEncoding('utf8').on('data', (chunk) => (body += chunk));
      client.resume();
      await new Promise((resolve) => client.once('end', resolve));
      expect(client.complete).toBe(true);
      expect(body.split('event: message').length - 1).toBe(written);
    });

    test('keeps receiving live events behind a snapshot larger than the limit', () => {
      const unsubscribe = jest.fn();
      activateReplay(
        {
          subscription: { activate: jest.fn(), unsubscribe },
          resumeState: {
            runSteps: [],
            aggregatedContent: [{ type: 'text', text: 'x'.repeat(20 * MB) }],
          },
          pendingEvents: [],
        } as unknown as SubscribeWithResumeResult,
        res,
        new AbortController().signal,
        write,
        () => undefined,
        'stream-1',
      );

      expect(res.writableLength).toBeGreaterThan(5 * MB);
      expect(write(delta)).toBe(true);
      expect(res.writableEnded).toBe(false);
      expect(unsubscribe).not.toHaveBeenCalled();
      /** An open stream has no idle timer, so a quiet run never closes it. */
      expect(res.socket?.timeout ?? 0).toBe(0);

      let live = 1;
      while (live < 3000 && write(delta)) live += 1;
      expect(live * delta.data.text.length).toBeLessThan(5 * MB);
    });

    test('leaves the run going and gets the full reply after reconnecting', async () => {
      const manager = new GenerationJobManagerClass();
      manager.configure({
        jobStore: new InMemoryJobStore({ ttlAfterComplete: 60_000 }),
        eventTransport: new InMemoryEventTransport(),
        isRedis: false,
      });
      manager.initialize();
      const job = await manager.createJob('stream-1', 'user-1');
      const reply = { type: 'text' as const, text: '' };
      manager.setContentParts('stream-1', [reply]);
      const say = async (text: string) => {
        reply.text += text;
        await manager.emitChunk('stream-1', {
          event: 'on_message_delta',
          data: { delta: { content: [{ type: 'text', text }] } },
        });
      };
      const attach = (isResume: boolean, writeEvent: typeof write) =>
        attachReplayStream({
          jobs: manager,
          job,
          streamId: 'stream-1',
          isResume,
          res: isResume ? { writableEnded: false } : (res as unknown as Response),
          signal: new AbortController().signal,
          expectedCreatedAt: job.createdAt,
          writeEvent,
          onDone: () => undefined,
          onError: () => undefined,
        });

      const stalled = await attach(false, write);
      for (let i = 0; i < 3000 && !res.writableEnded; i++) await say('x'.repeat(10 * 1024));
      expect(res.writableEnded).toBe(true);
      stalled?.unsubscribe();
      await say(' said while away');

      expect(job.abortController.signal.aborted).toBe(false);
      expect((await manager.getJob('stream-1'))?.status).toBe('running');

      const frames: unknown[] = [];
      const resumed = await attach(true, (frame) => frames.push(frame) > 0);
      expect(frames).toMatchObject([
        { sync: true, resumeState: { aggregatedContent: [{ text: reply.text }] } },
      ]);
      await say(' and live again');
      expect(JSON.stringify(frames[1])).toContain(' and live again');

      resumed?.unsubscribe();
      await manager.destroy();
    });
  });

  test('activateReplay with includeCreated writes created before sync and stops if write fails', () => {
    const activate = jest.fn();
    const unsubscribe = jest.fn();
    const synced = jest.fn();
    const written: unknown[] = [];
    const replay: SubscribeWithResumeResult = {
      subscription: { activate, unsubscribe },
      resumeState: { runSteps: [], aggregatedContent: [] },
      pendingEvents: [],
      createdEvent: {
        created: true,
        streamId: 'stream-1',
        message: { messageId: 'u-1', sender: 'User', isCreatedByUser: true },
      },
    };

    const result = activateReplay(
      replay,
      { writableEnded: false },
      new AbortController().signal,
      (frame) => {
        written.push(frame);
        return true;
      },
      synced,
      'stream-1',
      true,
    );

    expect(result).toBe(replay.subscription);
    expect(written).toEqual([
      replay.createdEvent,
      { sync: true, resumeState: replay.resumeState, pendingEvents: [] },
    ]);
    expect(synced).toHaveBeenCalledTimes(1);
    expect(activate).toHaveBeenCalledTimes(1);
    expect(unsubscribe).not.toHaveBeenCalled();

    const blockedActivate = jest.fn();
    const blockedUnsubscribe = jest.fn();
    const blockedSynced = jest.fn();
    activateReplay(
      { ...replay, subscription: { activate: blockedActivate, unsubscribe: blockedUnsubscribe } },
      { writableEnded: false },
      new AbortController().signal,
      () => false,
      blockedSynced,
      'stream-1',
      true,
    );

    expect(blockedUnsubscribe).toHaveBeenCalledTimes(1);
    expect(blockedActivate).not.toHaveBeenCalled();
    expect(blockedSynced).not.toHaveBeenCalled();
  });

  /** Another tab's list of running generations can bring its `resume=true` request in first. */
  test('the original connection gets the whole reply when a resuming reader attached before it @scenario:original-stream-behind-a-resume', async () => {
    const manager = new GenerationJobManagerClass();
    manager.configure({
      jobStore: new InMemoryJobStore({ ttlAfterComplete: 60_000 }),
      eventTransport: new InMemoryEventTransport(),
      isRedis: false,
    });
    manager.initialize();
    const job = await manager.createJob('stream-1', 'user-1', 'stream-1');
    const reply = { type: 'text' as const, text: '' };
    manager.setContentParts('stream-1', [reply]);
    const say = async (text: string) => {
      reply.text += text;
      await manager.emitChunk('stream-1', {
        event: 'on_message_delta',
        data: { id: 'step-1', delta: { content: [{ type: 'text', text }] } },
      });
    };
    const attach = async (isResume: boolean) => {
      const frames: unknown[] = [];
      const subscription = await attachReplayStream({
        jobs: manager,
        job,
        streamId: 'stream-1',
        isResume,
        res: { writableEnded: false },
        signal: new AbortController().signal,
        expectedCreatedAt: job.createdAt,
        writeEvent: (frame) => frames.push(frame) > 0,
        onDone: () => undefined,
        onError: () => undefined,
      });
      return { frames, subscription };
    };

    await manager.emitChunk('stream-1', {
      created: true,
      streamId: 'stream-1',
      message: { messageId: 'user-1', sender: 'User', isCreatedByUser: true },
    });
    await manager.emitChunk('stream-1', {
      event: 'on_run_step',
      data: { id: 'step-1', runId: 'run-1', index: 0, stepDetails: { type: 'message_creation' } },
    });
    await say('Hello ');

    const other = await attach(true);
    const original = await attach(false);
    await say('world');

    expect(original.frames).toMatchObject([
      { created: true, message: { messageId: 'user-1' } },
      {
        sync: true,
        resumeState: { runSteps: [{ id: 'step-1' }], aggregatedContent: [{ text: 'Hello ' }] },
      },
      { event: 'on_message_delta', data: { delta: { content: [{ text: 'world' }] } } },
    ]);
    expect(other.frames).toHaveLength(2);

    other.subscription?.unsubscribe();
    original.subscription?.unsubscribe();
    await manager.destroy();
  });

  test('attachReplayStream passes onInitialReplay for initial attachments and activates inline replay', async () => {
    const activate = jest.fn();
    const unsubscribe = jest.fn();
    const markSyncSent = jest.fn();
    const written: unknown[] = [];

    const jobs = {
      subscribe: jest.fn(async (_streamId, _onChunk, _onDone, _onError, options) => {
        return options?.onInitialReplay?.({
          subscription: { activate, unsubscribe },
          resumeState: { runSteps: [], aggregatedContent: [] },
          pendingEvents: [],
          createdEvent: {
            created: true,
            streamId: 'stream-1',
            message: { messageId: 'u-1', sender: 'User', isCreatedByUser: true },
          },
        });
      }),
      subscribeWithResume: jest.fn(),
      markSyncSent,
      follow: jest.fn(),
    };

    const subscription = await attachReplayStream({
      jobs,
      job: { metadata: { userId: 'user-1' } },
      streamId: 'stream-1',
      isResume: false,
      res: { writableEnded: false },
      signal: new AbortController().signal,
      expectedCreatedAt: 1000,
      writeEvent: (frame) => {
        written.push(frame);
        return true;
      },
      onDone: jest.fn(),
      onError: jest.fn(),
    });

    expect(subscription).toEqual({ activate, unsubscribe });
    expect(jobs.subscribeWithResume).not.toHaveBeenCalled();
    expect(written).toHaveLength(2);
    expect(written[0]).toMatchObject({ created: true });
    expect(written[1]).toMatchObject({ sync: true });
    expect(markSyncSent).toHaveBeenCalledWith('stream-1', 1000);
    expect(jobs.follow).not.toHaveBeenCalled();
    expect(activate).toHaveBeenCalledTimes(1);
  });
});
