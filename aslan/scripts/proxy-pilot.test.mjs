import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const root = new URL('../', import.meta.url);

test('proxy pilot keeps attached reads separate from native acquisition', async () => {
  const [definition, instructions, config] = await Promise.all([
    readFile(new URL('agents/proxy-pilot.json', root), 'utf8').then(JSON.parse),
    readFile(new URL('agents/proxy-pilot.md', root), 'utf8'),
    readFile(new URL('config/proxy-pilot.example.yaml', root), 'utf8'),
  ]);

  assert.equal(definition.name, 'Resource Provisioner SDK');
  assert.equal(definition.stateful_code_sessions, true);
  assert.equal(definition.stateful_code_environment, 'conversation');
  assert.equal(definition.code_environment_id, 'proxy-pilot');
  assert.ok(definition.tools.includes('execute_code'));
  assert.equal(definition.tool_options.acquire_proxy.approval_mode, 'ask');
  assert.match(instructions, /Scripts and raw HTTP are strictly read-only/);
  assert.match(instructions, /personaId, resourceProvider, selection, idempotencyKey/);
  assert.match(instructions, /native `acquire_proxy`/);
  assert.match(config, /stateful_code_sessions/);
  assert.match(config, /allowedEnvironments: \['conversation'\]/);
  assert.match(config, /allowPrincipalWorkers: true/);
  assert.match(config, /tokenEnv: CODE_BRIDGE_ADMIN_TOKEN/);
  assert.match(config, /default: allow/);
});
