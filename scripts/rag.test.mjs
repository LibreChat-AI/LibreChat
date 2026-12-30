import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

// js-yaml is a dependency of packages/api, not of the root manifest.
const { load } = createRequire(new URL('../packages/api/package.json', import.meta.url))('js-yaml');
const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

/** Credentials that the RAG API reads itself, by the names in its own documentation. */
const own = [
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AZURE_OPENAI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_KEY',
  'HF_TOKEN',
  'JWT_SECRET',
  'OPENAI_API_KEY',
  'POSTGRES_PASSWORD',
  'RAG_GOOGLE_API_KEY',
  'RAG_JWT_SECRET',
  'RAG_OPENAI_API_KEY',
];
/** Named like a credential, but public or for tests. */
const open = [
  'DISCORD_EDGE_VERIFY_KEY',
  'E2E_USER_PASSWORD',
  'FIREBASE_API_KEY',
  'LANGFUSE_PUBLIC_KEY',
  'RUM_PUBLIC_TOKEN',
];
/** Retired keys removed from .env.example that older .env files may still carry. */
const retired = ['ZAPIER_NLA_API_KEY'];
const credential =
  /(_KEY|_KEY_PREVIOUS|_IV|_SECRET|_TOKEN|_PASSWORD|_CREDENTIALS|_CONNECTION_STRING|_AUTH_HEADER|_AUTHORIZATION|_JWK_JSON|_BASE64|_DESTINATION_KEYS|MONGO_URI|REDIS_URI)$/;

for (const file of ['docker-compose.yml', 'deploy-compose.yml']) {
  const environment = Object.fromEntries(
    load(read(file)).services.rag_api.environment.map((entry) => entry.split(/=(.*)/s, 2)),
  );

  test(`${file} gives the RAG API its own credentials only`, () => {
    const names = [...read('.env.example').matchAll(/^#? ?([A-Z][A-Z0-9_]+)=/gm)]
      .map(([, name]) => name)
      .filter((name) => credential.test(name) && ![...own, ...open].includes(name));
    const missing = [...new Set([...names, ...retired])].filter((name) => environment[name] !== '');
    assert.deepEqual(missing, [], 'add these to the environment of rag_api as `- NAME=`');
  });

  test(`${file} leaves what the RAG API reads as it is in .env`, () => {
    assert.deepEqual(
      own.filter((name) => name in environment),
      [],
    );
  });
}
