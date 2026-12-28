import crypto from 'crypto';

/**
 * What `playwright.config.mock.ts` and the servers read to run agent runs in a process of their
 * own. Imported before that config, which writes the run's librechat.yaml as it loads.
 */
const port = (process.env.E2E_FAKE_BRIDGE_PORT ??= '8795');
process.env.E2E_AGENT_HOST_PORT ??= '3191';
process.env.E2E_HOSTED_CONTROL_PORT ??= '3192';
/** The two processes share a run's stream through Redis. */
process.env.E2E_STREAM_STORE = 'redis';
/** Each run has a new database, so it must not find what an earlier one left in Redis. */
export const redisPrefix =
  (process.env.E2E_REDIS_KEY_PREFIX ??= `LibreChatE2E-Hosted-${crypto.randomUUID()}`);
export const redisUri = (process.env.REDIS_URI ??= 'redis://127.0.0.1:6379/15');
/**
 * A sign-in that expires twice within seconds reconnects its MCP server six times. The seventh
 * would open the guard against servers that keep dropping, which no spec here is about.
 */
process.env.MCP_CB_MAX_CYCLES ??= '100';
process.env.E2E_CODE_BRIDGE_URL = `http://127.0.0.1:${port}/v1`;
process.env.E2E_CODE_BRIDGE_ADMIN_TOKEN ??= crypto.randomBytes(32).toString('hex');

export const bridgeUrl = `http://127.0.0.1:${port}`;
export const controlUrl = `http://127.0.0.1:${process.env.E2E_HOSTED_CONTROL_PORT}`;
