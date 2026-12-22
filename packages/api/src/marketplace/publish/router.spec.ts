import express from 'express';
import request from 'supertest';
import { createMarketplaceRouter } from '../router';
import { createKindRegistry } from '../kinds';

describe('publish routes', () => {
  it('answer 404 while the marketplace is disabled', async () => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      Object.assign(req, { user: { id: 'u1', role: 'USER' }, config: { config: {} } });
      next();
    });
    app.use(
      '/api/marketplace',
      createMarketplaceRouter({
        kinds: createKindRegistry([]),
        limiter: { limiterCache: () => undefined, removePorts: () => undefined },
      } as unknown as Parameters<typeof createMarketplaceRouter>[0]),
    );

    const create = await request(app)
      .post('/api/marketplace/listings')
      .send({ source: { type: 'skill', id: 'x' } });
    const version = await request(app).post('/api/marketplace/listings/abc/versions').send({});
    expect([create.status, version.status]).toEqual([404, 404]);
    expect(create.body).toEqual({ code: 'LISTING_DISABLED' });
  });
});
