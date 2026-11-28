import express from 'express';
import request from 'supertest';
import { validateAssistantAttachments } from './trashAccess';

function app(active: () => Promise<{ file_id: string; type: string }[]>) {
  const router = express();
  router.use(express.json());
  router.post(
    '/',
    (req, _res, next) => {
      req.body.endpointOption = { attachments: active() };
      next();
    },
    validateAssistantAttachments,
    (req, res) => {
      res.json(req.body.files);
    },
  );
  return router;
}

it('rejects the whole turn if an attachment is absent from the scoped active set', async () => {
  const response = await request(app(async () => [{ file_id: 'active', type: 'text/plain' }]))
    .post('/')
    .send({ files: [{ file_id: 'active' }, { file_id: 'unavailable' }] });
  expect(response.status).toBe(404);
});

it('uses canonical media types and preserves only the message metadata supplied by the composer', async () => {
  const response = await request(
    app(async () => [{ file_id: 'owned', type: 'text/plain', text: 'private extracted text' }]),
  )
    .post('/')
    .send({ files: [{ file_id: 'owned', type: 'image/png', filename: 'notes.txt' }] });
  expect(response.status).toBe(200);
  expect(response.body).toEqual([{ file_id: 'owned', type: 'text/plain', filename: 'notes.txt' }]);
});

it('returns an error without forwarding a database failure to the caller', async () => {
  const response = await request(
    app(async () => {
      throw new Error('private database information');
    }),
  )
    .post('/')
    .send({ files: [{ file_id: 'owned' }] });
  expect(response.status).toBe(500);
  expect(response.text).toBe('Internal Server Error');
});
