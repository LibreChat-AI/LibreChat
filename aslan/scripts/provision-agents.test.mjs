import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  loadMissionDefinition,
  loadPersonaDefinition,
  loadPlatformDefinition,
  loadProvisionerDefinition,
  provisionAgent,
  provisionAgents,
} from './provision-agents.mjs';

const definition = {
  name: 'Mission Planner',
  description: 'Guides planning',
  provider: 'Aslan',
  model: 'ergo',
  instructions: 'Ask questions and maintain the plan.',
  tools: ['web_search', 'artifacts'],
  artifacts: 'default',
};

function response(body, status = 200) {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function mockFetch(routes) {
  const calls = [];
  const impl = async (url, options = {}) => {
    const { method = 'GET' } = options;
    calls.push({ url, method, options });
    const key = `${method} ${url}`;
    const handler = routes[key];
    if (!handler) throw new Error(`Unexpected request: ${key}`);
    return handler;
  };
  return { calls, impl };
}

const listUrl = 'http://localhost:3080/api/agents/v1/agents?limit=100';

test('loads provider and model from the versioned agent definition', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'aslan-agents-'));
  try {
    await mkdir(path.join(root, 'agents'));
    await writeFile(
      path.join(root, 'agents', 'mission-planner.json'),
      JSON.stringify({
        name: 'Mission Planner',
        provider: 'Aslan',
        model: 'ergo',
        tools: ['web_search', 'artifacts'],
      }),
    );
    await writeFile(
      path.join(root, 'agents', 'mission-planner.md'),
      '# Mission Planner\n\nAsk questions.\n',
    );

    const loaded = await loadMissionDefinition({ root });
    assert.equal(loaded.name, 'Mission Planner');
    assert.equal(loaded.provider, 'Aslan');
    assert.equal(loaded.model, 'ergo');
    assert.match(loaded.instructions, /Ask questions/);
    assert.equal(Object.hasOwn(loaded, 'id'), false);

    const source = JSON.parse(
      await readFile(path.join(root, 'agents', 'mission-planner.json'), 'utf8'),
    );
    assert.equal(source.provider, 'Aslan');
    assert.equal(source.model, 'ergo');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('enables strict tool calling only on Aslan endpoint requests', async () => {
  const source = await readFile(
    new URL('../config/librechat.example.yaml', import.meta.url),
    'utf8',
  );
  const [aslan, inkling] = source.split('- name: Inkling');
  assert.match(aslan, /name: Aslan[\s\S]*?addParams:\s*\n\s+supportsStrictToolCalling: true/);
  assert.doesNotMatch(inkling, /supportsStrictToolCalling/);
});

test('creates Mission Planner when no accessible agent has its name', async () => {
  const { calls, impl } = mockFetch({
    [`GET ${listUrl}`]: response({ data: [], has_more: false, after: null }),
    'POST http://localhost:3080/api/agents/v1/agents': response({ id: 'agent_new' }, 201),
  });

  const result = await provisionAgent({ definition, token: 'secret', fetchImpl: impl });
  assert.deepEqual(result, { action: 'created', agent: { id: 'agent_new' } });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].options.headers.Authorization, 'Bearer secret');
  assert.deepEqual(JSON.parse(calls[1].options.body), definition);
});

test('updates the unique matching agent instead of creating a duplicate', async () => {
  const { calls, impl } = mockFetch({
    [`GET ${listUrl}`]: response({
      data: [{ id: 'agent_existing', name: 'Mission Planner' }],
      has_more: false,
      after: null,
    }),
    'PATCH http://localhost:3080/api/agents/v1/agents/agent_existing': response({
      id: 'agent_existing',
      name: 'Mission Planner',
    }),
  });

  const result = await provisionAgent({ definition, token: 'secret', fetchImpl: impl });
  assert.equal(result.action, 'updated');
  assert.equal(result.agent.id, 'agent_existing');
  assert.equal(calls.length, 2);
});

test('follows Management API pagination before resolving the agent name', async () => {
  const secondUrl = `${listUrl}&cursor=next-page`;
  const { calls, impl } = mockFetch({
    [`GET ${listUrl}`]: response({ data: [], has_more: true, after: 'next-page' }),
    [`GET ${secondUrl}`]: response({
      data: [{ id: 'agent_later', name: 'Mission Planner' }],
      has_more: false,
      after: null,
    }),
    'PATCH http://localhost:3080/api/agents/v1/agents/agent_later': response({ id: 'agent_later' }),
  });

  const result = await provisionAgent({ definition, token: 'secret', fetchImpl: impl });
  assert.equal(result.agent.id, 'agent_later');
  assert.equal(calls.length, 3);
  assert.match(calls[1].url, /cursor=next-page/);
});

test('updates an explicitly selected agent ID without listing agents', async () => {
  const { calls, impl } = mockFetch({
    'GET http://localhost:3080/api/agents/v1/agents/agent_chosen': response({
      id: 'agent_chosen',
      name: 'Mission Planner',
    }),
    'PATCH http://localhost:3080/api/agents/v1/agents/agent_chosen': response({
      id: 'agent_chosen',
    }),
  });

  const result = await provisionAgent({
    definition,
    token: 'secret',
    agentId: 'agent_chosen',
    fetchImpl: impl,
  });
  assert.equal(result.agent.id, 'agent_chosen');
  assert.equal(calls.length, 2);
});

test('rejects duplicate names instead of updating an arbitrary agent', async () => {
  const { impl } = mockFetch({
    [`GET ${listUrl}`]: response({
      data: [
        { id: 'agent_one', name: 'Mission Planner' },
        { id: 'agent_two', name: 'Mission Planner' },
      ],
      has_more: false,
      after: null,
    }),
  });

  await assert.rejects(
    provisionAgent({ definition, token: 'secret', fetchImpl: impl }),
    /Multiple accessible agents.*MISSION_PLANNER_AGENT_ID/,
  );
});

test('reports only the HTTP status and stable error code for API failures', async () => {
  const { impl } = mockFetch({
    [`GET ${listUrl}`]: response(
      { error: { code: 'permission_denied', message: 'Sensitive upstream detail' } },
      403,
    ),
  });

  await assert.rejects(
    provisionAgent({ definition, token: 'secret', fetchImpl: impl }),
    (error) => {
      assert.match(error.message, /403 \(permission_denied\)/);
      assert.doesNotMatch(error.message, /Sensitive upstream detail/);
      assert.doesNotMatch(error.message, /Bearer|secret/);
      return true;
    },
  );
});

test('requires provider, model, and management token before executing writes', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'aslan-agents-'));
  try {
    await mkdir(path.join(root, 'agents'));
    await writeFile(
      path.join(root, 'agents', 'mission-planner.json'),
      JSON.stringify({ name: 'Mission Planner', model: 'inkling2-small' }),
    );
    await writeFile(path.join(root, 'agents', 'mission-planner.md'), 'Ask questions.');
    await assert.rejects(loadMissionDefinition({ root }), /Agent provider/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }

  await assert.rejects(
    provisionAgent({ definition, token: '', fetchImpl: async () => response({}) }),
    /LIBRECHAT_MANAGEMENT_TOKEN/,
  );
});

test('loads Persona Creator for independent use and artifact generation', async () => {
  const persona = await loadPersonaDefinition();
  assert.equal(persona.name, 'Persona Creator');
  assert.equal(persona.provider, 'Aslan');
  assert.equal(persona.model, 'ergo');
  assert.deepEqual(persona.tools, [
    'web_search',
    'create_persona_cards',
    'get_persona_card',
    'list_persona_cards',
    'update_persona_card',
    'delete_persona_card',
    'get_mission_plan',
    'list_mission_plans',
    'submit_persona_cards',
    'artifacts',
  ]);
  assert.deepEqual(persona.edges, []);
  assert.deepEqual(persona.conversation_starters, []);
  assert.match(persona.instructions, /invoked independently/);
  assert.match(persona.instructions, /persona-definitions/);
  assert.match(persona.instructions, /persona concepts are a starting point/);
  assert.match(persona.instructions, /always invite one focused review question/);
  assert.match(persona.instructions, /create_persona_cards/);
  assert.match(persona.instructions, /artifact's `persona_id`/);
  assert.match(persona.instructions, /Resource Provisioner persona selection/);
  assert.match(persona.instructions, /update_persona_card/);
  assert.match(persona.instructions, /omit `missionPlanId`/);
});

test('loads Mission Planner with direct web search and the persona creation handoff', async () => {
  const mission = await loadMissionDefinition({ personaCreatorId: 'agent_persona' });
  assert.equal(mission.provider, 'Aslan');
  assert.equal(mission.model, 'ergo');
  assert.deepEqual(mission.tools, [
    'web_search',
    'create_mission_plan',
    'get_mission_plan',
    'list_mission_plans',
    'update_mission_plan',
    'delete_mission_plan',
    'list_persona_cards',
    'get_persona_card',
    'artifacts',
  ]);
  assert.equal(mission.edges.length, 1);
  assert.equal(mission.edges[0].to, 'agent_persona');
  assert.equal(mission.edges[0].edgeType, 'handoff');
  assert.match(mission.edges[0].description, /explicitly approves/);
  assert.match(mission.instructions, /Only when the latest operator message explicitly approves/);
  assert.match(mission.instructions, /create_mission_plan/);
  assert.match(mission.instructions, /includeCards: true/);
  assert.deepEqual(mission.conversation_starters, []);
});

test('loads Aslan Platform with interactive specialist handoffs', async () => {
  const platform = await loadPlatformDefinition({
    missionPlannerId: 'agent_mission',
    personaCreatorId: 'agent_persona',
    researchAgentId: 'agent_research',
  });
  assert.equal(platform.name, 'Aslan Platform');
  assert.equal(platform.provider, 'Aslan');
  assert.equal(platform.model, 'ergo');
  assert.deepEqual(platform.tools, ['artifacts']);
  assert.deepEqual(platform.conversation_starters, []);
  assert.deepEqual(
    platform.edges.map((edge) => edge.to),
    ['agent_mission', 'agent_persona', 'agent_research'],
  );
  assert.ok(platform.edges.every((edge) => edge.edgeType === 'handoff'));
  assert.match(platform.edges[0].description, /continue an existing mission-planning conversation/);
  assert.match(platform.edges[1].description, /Do not use this to bypass Mission Planner/);
  assert.match(platform.instructions, /Hand the answer back to the same specialist/);
  assert.match(platform.instructions, /current conversation, not in a separate chat/);
});

test('loads Resource Provisioner with five native tools and approval-gated mutations', async () => {
  const provisioner = await loadProvisionerDefinition();
  assert.equal(provisioner.provider, 'Aslan');
  assert.equal(provisioner.model, 'ergo');
  assert.deepEqual(provisioner.tools, [
    'list_mission_plans',
    'list_persona_cards',
    'get_persona_card',
    'get_resource_providers',
    'discover_resource_options',
    'acquire_resource',
    'inspect_resource',
    'cleanup_resource',
  ]);
  assert.deepEqual(provisioner.conversation_starters, []);
  assert.equal(provisioner.tool_options.acquire_resource.approval_mode, 'ask');
  assert.equal(provisioner.tool_options.cleanup_resource.approval_mode, 'ask');
  assert.equal(provisioner.tool_options.acquire_proxy, undefined);
  assert.match(provisioner.instructions, /isolated provisioning sandbox/);
  assert.match(provisioner.instructions, /existing Persona Creator card/);
  assert.match(provisioner.instructions, /persistent `personaId`/);
  assert.match(provisioner.instructions, /current tenant\/user/);
  assert.match(provisioner.instructions, /Align acquisition with the selected persona/);
  assert.match(
    provisioner.instructions,
    /`location`, `occupation`, `interests`, `active_hours`, and `details`/,
  );
  assert.match(
    provisioner.instructions,
    /home location is not automatically the right exit location/,
  );
  assert.match(provisioner.instructions, /fictional backstory/);
  assert.match(provisioner.instructions, /does not replace acquisition approval/);
  assert.doesNotMatch(provisioner.instructions, /fixed organization and persona/);
  assert.match(provisioner.instructions, /`next\[\]`/);
  assert.match(provisioner.instructions, /`requirements\[\]`/);
  assert.match(provisioner.instructions, /lists unresolved inputs/);
  assert.match(provisioner.instructions, /selection: \{\}/);
  assert.match(provisioner.instructions, /`relaxations\[\]`/);
  assert.match(provisioner.instructions, /one or two explicit `changes`/);
  assert.match(provisioner.instructions, /point-in-time/);
  assert.match(provisioner.instructions, /Acquisition revalidates/);
  assert.match(provisioner.instructions, /exact `candidate.selection`/);
  assert.match(provisioner.instructions, /AgentCard and BYOC discovery require/);
  assert.match(provisioner.instructions, /top-level `personaId`/);
  assert.match(provisioner.instructions, /BYOC discovery and acquisition accept only/);
  assert.match(provisioner.instructions, /card_number/);
  assert.match(provisioner.instructions, /always infers the provider from inventory/);
  assert.match(provisioner.instructions, /identical same-key replay returns the same Resource/);
  assert.match(provisioner.instructions, /changed payload with the same key conflicts/);
  assert.match(provisioner.instructions, /org_id/);
  assert.match(provisioner.instructions, /persona_id/);
  assert.match(provisioner.instructions, /shared rotating access/);
  assert.match(provisioner.instructions, /proxies available in xyz city/);
});

test('provisions specialists before binding their IDs into Aslan Platform', async () => {
  const ids = {
    'Research Agent': 'agent_research',
    'Persona Creator': 'agent_persona',
    'Mission Planner': 'agent_mission',
    'Resource Provisioner': 'agent_provisioner',
    'Aslan Platform': 'agent_platform',
  };
  const calls = [];
  const provision = async (input) => {
    calls.push(input);
    return { action: 'created', agent: { id: ids[input.definition.name] } };
  };
  await provisionAgents({
    env: { LIBRECHAT_URL: 'http://localhost:3080', LIBRECHAT_MANAGEMENT_TOKEN: 'secret' },
    provision,
    log: () => {},
  });

  assert.deepEqual(
    calls.map((call) => call.definition.name),
    [
      'Research Agent',
      'Persona Creator',
      'Mission Planner',
      'Resource Provisioner',
      'Aslan Platform',
    ],
  );
  assert.deepEqual(
    calls.map((call) => call.definition.conversation_starters),
    [[], [], [], [], []],
  );
  assert.equal(calls[2].definition.edges[0].to, 'agent_persona');
  assert.deepEqual(
    calls[4].definition.edges.map((edge) => edge.to),
    ['agent_mission', 'agent_persona', 'agent_research'],
  );
  assert.equal(calls[4].agentId, undefined);
});

test('makes Aslan Platform the prioritized default for new chats', async () => {
  const source = await readFile(
    new URL('../config/librechat.example.yaml', import.meta.url),
    'utf8',
  );
  assert.match(source, /modelSpecs:\s*\n\s*prioritize: true/);
  assert.match(source, /name: aslan-platform[\s\S]*?default: true/);
  assert.match(source, /name: aslan-platform[\s\S]*?showOnLanding: true/);
  assert.match(source, /conversation_starters: \[\]/);
  assert.doesNotMatch(
    source,
    /What would you like to accomplish\?|Plan a mission|Create a persona/,
  );
  assert.match(source, /endpoint: agents\s*\n\s*agent_id: '\$\{ASLAN_PLATFORM_AGENT_ID\}'/);
  assert.doesNotMatch(source, /modelSpecs:[\s\S]*?enforce: true/);
  assert.match(source, /name: resource-provisioner[\s\S]*?default: false/);
  assert.match(source, /agent_id: '\$\{RESOURCE_PROVISIONER_AGENT_ID\}'/);
  assert.match(
    source,
    /toolApproval:\s*\n\s*enabled: true\s*\n\s*mode: bypass\s*\n\s*ask: \['acquire_resource', 'cleanup_resource', 'acquire_proxy'\]/,
  );
});

test('documents native acquisition and cleanup approval alongside SDK compatibility', async () => {
  const source = await readFile(new URL('../README.md', import.meta.url), 'utf8');
  assert.match(source, /ask: \['acquire_resource', 'cleanup_resource', 'acquire_proxy'\]/);
  assert.match(source, /legacy `acquire_proxy`, `verify_proxy`, and `get_persona_resources`/);
  assert.match(source, /deliberately absent from this saved agent/);
});
