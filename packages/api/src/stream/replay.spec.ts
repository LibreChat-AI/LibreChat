import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { SubscribeWithResumeResult } from '~/types/stream';
import { activateReplay, attachReplayStream, closeReconnectableStream } from './replay';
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
    };

    const subscription = await attachReplayStream({
      jobs,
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
    expect(activate).toHaveBeenCalledTimes(1);
  });
});
