import express from 'express';
import request from 'supertest';
import { RetentionMode } from 'librechat-data-provider';
import type { AcceptRatingDeps } from './rating';
import { createAcceptRatingHandler } from './rating';

const app = (deps: Partial<AcceptRatingDeps> = {}, retentionMode?: RetentionMode) => {
  const acceptToolRating = jest.fn(async () => true);
  const stampForcedRetention = jest.fn(async () => undefined);
  const server = express();
  server.use(express.json());
  server.use((req, _res, next) => {
    Object.assign(req, { user: { id: 'u' }, config: { interfaceConfig: { retentionMode } } });
    next();
  });
  server.put(
    '/:conversationId/:messageId/rating',
    createAcceptRatingHandler({
      acceptToolRating,
      retentionStore: { stampForcedRetention },
      ...deps,
    }),
  );
  return { server, acceptToolRating, stampForcedRetention };
};
const send = (server: express.Express, body: object) =>
  request(server).put('/c/m/rating').send(body);

describe('accepting the rating of a tool call', () => {
  it('saves it for the signed-in user', async () => {
    const { server, acceptToolRating, stampForcedRetention } = app();
    await send(server, { toolCallId: 'call', stepId: 'step', userId: 'other' }).expect(204);
    expect(acceptToolRating).toHaveBeenCalledWith({
      userId: 'u',
      conversationId: 'c',
      messageId: 'm',
      toolCallId: 'call',
      stepId: 'step',
    });
    expect(stampForcedRetention).not.toHaveBeenCalled();
  });

  it('keeps forced temporary retention', async () => {
    const { server, stampForcedRetention } = app({}, RetentionMode.EPHEMERAL);
    await send(server, { toolCallId: 'call' }).expect(204);
    expect(stampForcedRetention).toHaveBeenCalledTimes(1);
  });

  it.each([{}, { toolCallId: '' }, { toolCallId: { $ne: null } }, { toolCallId: 'c', stepId: 1 }])(
    'refuses %j',
    async (body) => {
      const { server, acceptToolRating } = app();
      await send(server, body).expect(400);
      expect(acceptToolRating).not.toHaveBeenCalled();
    },
  );

  it('tells a missing call from a failure, and says nothing about the failure', async () => {
    await send(app({ acceptToolRating: async () => false }).server, { toolCallId: 'x' }).expect(
      404,
    );
    const failing = app({ acceptToolRating: () => Promise.reject(new Error('secret host')) });
    const { body } = await send(failing.server, { toolCallId: 'x' }).expect(500);
    expect(JSON.stringify(body)).not.toContain('secret');
  });
});
