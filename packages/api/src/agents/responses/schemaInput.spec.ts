import express from 'express';
import request from 'supertest';
import mongoSanitize from 'express-mongo-sanitize';
import { createRequestSanitizer } from '~/middleware/sanitize';
import { restoreResponseToolSchemas } from './schemaInput';

const endpoint = '/api/agents/v1/responses';

function createApp() {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    Object.defineProperty(req, 'query', { value: req.query, writable: true });
    next();
  });
  app.use(createRequestSanitizer(mongoSanitize));
  app.post(
    endpoint,
    (req, res, next) => {
      if (req.header('authorization') !== 'Bearer fixture') {
        res.sendStatus(401);
        return;
      }
      next();
    },
    restoreResponseToolSchemas,
  );
  app.use((req, res) => {
    res.json({ body: req.body, query: req.query });
  });
  return app;
}

const app = createApp();
const definition = {
  type: 'object',
  $defs: { value: { type: 'string' } },
  properties: { lookup: { anyOf: [{ $ref: '#/$defs/value' }] } },
};
const body = {
  tools: [{ type: 'function', name: 'lookup', parameters: definition }],
  metadata: { $where: 'drop', keep: true },
};

it('preserves local schema keywords only within caller function parameters at the authenticated endpoint', async () => {
  const response = await request(app)
    .post(endpoint + '?$ne=bad&keep=yes')
    .set('authorization', 'Bearer fixture')
    .send(body)
    .expect(200);
  expect(response.body).toEqual({
    body: { tools: body.tools, metadata: { keep: true } },
    query: { keep: 'yes' },
  });
  const other = await request(app).post('/api/agents/v1/chat/completions').send(body).expect(200);
  expect(other.body.body.tools[0].parameters).not.toHaveProperty('$defs');
  const hosted = await request(app)
    .post(endpoint)
    .set('authorization', 'Bearer fixture')
    .send({ tools: [{ ...body.tools[0], type: 'hosted' }] })
    .expect(200);
  expect(hosted.body.body.tools[0].parameters).not.toHaveProperty('$defs');
});

it('drops the keys that schema generators add and the model does not need', async () => {
  const value = { $comment: 'internal', type: 'string' };
  const parameters = {
    $schema: 'http://json-schema.org/draft-07/schema#',
    $id: 'https://example.invalid/lookup',
    ...definition,
    $defs: { value },
  };
  const response = await request(app)
    .post(endpoint)
    .set('authorization', 'Bearer fixture')
    .send({ tools: [{ type: 'function', name: 'lookup', parameters }] })
    .expect(200);
  expect(response.body.body.tools[0].parameters).toEqual(definition);
});

it.each([
  { $where: 'unsafe' },
  { properties: { field: { $id: 'https://example.invalid/nested' } } },
  { properties: { $schema: { type: 'string' } } },
  { $ref: 'https://example.invalid/schema' },
  { $ref: '#/definitions/__proto__' },
  { $ref: '#/definitions/%63onstructor' },
  { $ref: '#/definitions/~4invalid' },
  { default: { $ref: '#/properties/field' } },
  { $defs: ['invalid'] },
  { $defs: { field: null } },
  JSON.parse('{"properties":{"__proto__":{}}}'),
])('rejects an unsafe parameter schema after authenticating the caller', async (parameters) => {
  const data = { tools: [{ type: 'function', name: 'lookup', parameters }] };
  await request(app).post(endpoint).send(data).expect(401);
  const result = await request(app)
    .post(endpoint)
    .set('authorization', 'Bearer fixture')
    .send(data)
    .expect(400);
  expect(result.body.error.code).toBe('invalid_tool_schema');
});
