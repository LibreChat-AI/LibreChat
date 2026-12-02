/**
 * Loads the real ingress route against the real packages. Only the app's own singletons are
 * stood in for, so a dependency the handler needs and the route does not pass fails here.
 */
const express = require('express');
const request = require('supertest');

jest.mock('~/server/services/Agents/triggers', () => ({ enqueueAgentTrigger: jest.fn() }));
jest.mock('~/server/services/Config/app', () => ({ getAppConfig: jest.fn() }));

const { getAppConfig } = require('~/server/services/Config/app');
const router = require('../ingress');

const app = express();
app.use('/api/agents/events/in', router);

describe('agent event ingress route', () => {
  beforeEach(() => {
    getAppConfig.mockReset();
  });

  it('answers 404 with no session while events are off, reading the base config only', async () => {
    getAppConfig.mockResolvedValue({ endpoints: { agents: {} } });
    const res = await request(app)
      .post('/api/agents/events/in/github')
      .set('content-type', 'application/json')
      .send('{"action":"submitted"}');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ code: 'not_found' });
    expect(getAppConfig).toHaveBeenCalledWith({ baseOnly: true });
  });

  it('refuses an unsigned delivery once events are on', async () => {
    getAppConfig.mockResolvedValue({
      endpoints: {
        agents: {
          events: {
            enabled: true,
            github: {
              appId: '${INGRESS_SPEC_APP_ID}',
              privateKey: '${INGRESS_SPEC_KEY}',
              webhookSecret: '${INGRESS_SPEC_SECRET}',
            },
          },
        },
      },
    });
    process.env.INGRESS_SPEC_APP_ID = '1';
    process.env.INGRESS_SPEC_KEY = 'not-a-real-key';
    process.env.INGRESS_SPEC_SECRET = 'spec-secret';
    try {
      const res = await request(app)
        .post('/api/agents/events/in/github')
        .set('content-type', 'application/json')
        .set('x-github-event', 'pull_request_review')
        .send('{"action":"submitted"}');
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ code: 'signature' });
    } finally {
      delete process.env.INGRESS_SPEC_APP_ID;
      delete process.env.INGRESS_SPEC_KEY;
      delete process.env.INGRESS_SPEC_SECRET;
    }
  });

  it("takes a webhook source's or a GitHub token connection's delivery at its own address", async () => {
    getAppConfig.mockResolvedValue({ endpoints: { agents: { events: { enabled: true } } } });
    // An address that cannot be a connection id is refused without a lookup, as a bad signature.
    const addressed = await request(app)
      .post('/api/agents/events/in/webhook/conn_not-an-id')
      .set('content-type', 'application/json')
      .send('{"type":"invoice.paid"}');
    expect(addressed.status).toBe(401);
    expect(addressed.body).toEqual({ code: 'signature' });
    // GitHub takes addressed deliveries for its token connections whether or not new ones are
    // offered, so existing ones keep working; an address that is no connection id names nothing.
    const unset = await request(app)
      .post('/api/agents/events/in/github/conn_not-an-id')
      .set('content-type', 'application/json')
      .send('{"action":"submitted"}');
    expect(unset.status).toBe(401);
    expect(unset.body).toEqual({ code: 'signature' });
    getAppConfig.mockResolvedValue({
      endpoints: {
        agents: { events: { enabled: true, connections: { kinds: ['github_token'] } } },
      },
    });
    const github = await request(app)
      .post('/api/agents/events/in/github/conn_not-an-id')
      .set('content-type', 'application/json')
      .send('{"action":"submitted"}');
    expect(github.status).toBe(401);
    expect(github.body).toEqual({ code: 'signature' });
  });

  it('takes only POST', async () => {
    getAppConfig.mockResolvedValue({ endpoints: { agents: {} } });
    const res = await request(app).get('/api/agents/events/in/github');
    expect(res.status).toBe(404);
  });
});
