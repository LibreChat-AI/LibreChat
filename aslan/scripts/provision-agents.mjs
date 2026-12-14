#!/usr/bin/env node

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const AGENTS_PATH = '/api/agents/v1/agents';
const ROOT = fileURLToPath(new URL('../', import.meta.url));
const AGENT_ID_ENV = {
  'Mission Planner': 'MISSION_PLANNER_AGENT_ID',
  'Persona Creator': 'PERSONA_CREATOR_AGENT_ID',
  'Research Agent': 'RESEARCH_AGENT_ID',
  'Resource Provisioner': 'RESOURCE_PROVISIONER_AGENT_ID',
  'Aslan Platform': 'ASLAN_PLATFORM_AGENT_ID',
};

function required(value, name) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${name} is required`);
  }
  return value.trim();
}

async function loadDefinition(root, slug) {
  const directory = path.join(root, 'agents');
  const [metadata, instructions] = await Promise.all([
    readFile(path.join(directory, `${slug}.json`), 'utf8').then(JSON.parse),
    readFile(path.join(directory, `${slug}.md`), 'utf8'),
  ]);

  return {
    ...metadata,
    provider: required(metadata.provider, 'Agent provider'),
    model: required(metadata.model, 'Agent model'),
    instructions: required(instructions, `${slug}.md instructions`),
  };
}

export async function loadMissionDefinition({ root = ROOT, personaCreatorId } = {}) {
  const definition = await loadDefinition(root, 'mission-planner');
  if (personaCreatorId) {
    definition.edges = definition.edges?.map((edge) => ({
      ...edge,
      to: edge.to === 'persona-creator' ? personaCreatorId : edge.to,
    }));
  }
  return definition;
}

export async function loadResearchDefinition({ root = ROOT } = {}) {
  return loadDefinition(root, 'research-agent');
}

export async function loadPersonaDefinition({ root = ROOT } = {}) {
  return loadDefinition(root, 'persona-creator');
}

export async function loadProvisionerDefinition({ root = ROOT } = {}) {
  return loadDefinition(root, 'resource-provisioner');
}

export async function loadPlatformDefinition({
  root = ROOT,
  missionPlannerId,
  personaCreatorId,
  researchAgentId,
} = {}) {
  const definition = await loadDefinition(root, 'aslan-platform');
  const targets = {
    'mission-planner': missionPlannerId,
    'persona-creator': personaCreatorId,
    'research-agent': researchAgentId,
  };
  definition.edges = definition.edges?.map((edge) => ({
    ...edge,
    to: required(targets[edge.to], `Aslan Platform target ${edge.to}`),
  }));
  return definition;
}

async function request({ baseUrl, token, fetchImpl, method, route, body }) {
  const response = await fetchImpl(`${baseUrl}${route}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

  const payload = response.status === 204 ? null : await response.json().catch(() => null);
  if (!response.ok) {
    const code = payload?.error?.code;
    throw new Error(
      `Management API ${method} ${route} failed with ${response.status}${code ? ` (${code})` : ''}`,
    );
  }
  return payload;
}

async function listAgents({ baseUrl, token, fetchImpl }) {
  const agents = [];
  let cursor;

  do {
    const query = new URLSearchParams({ limit: '100' });
    if (cursor) query.set('cursor', cursor);
    const page = await request({
      baseUrl,
      token,
      fetchImpl,
      method: 'GET',
      route: `${AGENTS_PATH}?${query}`,
    });
    agents.push(...(page?.data ?? []));
    cursor = page?.has_more === true ? page.after : undefined;
  } while (cursor);

  return agents;
}

export async function provisionAgent({
  definition,
  baseUrl = 'http://localhost:3080',
  token,
  agentId,
  fetchImpl = fetch,
}) {
  const normalizedUrl = required(baseUrl, 'LIBRECHAT_URL').replace(/\/+$/, '');
  const bearer = required(token, 'LIBRECHAT_MANAGEMENT_TOKEN');
  required(definition?.name, 'Agent name');
  required(definition?.provider, 'Agent provider');
  required(definition?.model, 'Agent model');

  const options = { baseUrl: normalizedUrl, token: bearer, fetchImpl };
  let existing;
  if (agentId) {
    existing = await request({
      ...options,
      method: 'GET',
      route: `${AGENTS_PATH}/${encodeURIComponent(agentId)}`,
    });
  } else {
    const agents = await listAgents(options);
    const matches = agents.filter((agent) => agent.name === definition.name);
    if (matches.length > 1) {
      throw new Error(
        `Multiple accessible agents are named ${definition.name}; set ${AGENT_ID_ENV[definition.name] ?? 'AGENT_ID'}`,
      );
    }
    existing = matches[0];
  }

  if (existing) {
    const agent = await request({
      ...options,
      method: 'PATCH',
      route: `${AGENTS_PATH}/${encodeURIComponent(existing.id)}`,
      body: definition,
    });
    return { action: 'updated', agent };
  }

  const agent = await request({ ...options, method: 'POST', route: AGENTS_PATH, body: definition });
  return { action: 'created', agent };
}

export async function provisionAgents({
  env = process.env,
  provision = provisionAgent,
  log = console.log,
} = {}) {
  const research = await loadResearchDefinition();
  const researchResult = await provision({
    definition: research,
    baseUrl: env.LIBRECHAT_URL,
    token: env.LIBRECHAT_MANAGEMENT_TOKEN,
    agentId: env.RESEARCH_AGENT_ID || undefined,
  });
  log(`${research.name}: ${researchResult.action} ${researchResult.agent.id}`);

  const persona = await loadPersonaDefinition();
  const personaResult = await provision({
    definition: persona,
    baseUrl: env.LIBRECHAT_URL,
    token: env.LIBRECHAT_MANAGEMENT_TOKEN,
    agentId: env.PERSONA_CREATOR_AGENT_ID || undefined,
  });
  log(`${persona.name}: ${personaResult.action} ${personaResult.agent.id}`);

  const definition = await loadMissionDefinition({ personaCreatorId: personaResult.agent.id });
  const result = await provision({
    definition,
    baseUrl: env.LIBRECHAT_URL,
    token: env.LIBRECHAT_MANAGEMENT_TOKEN,
    agentId: env.MISSION_PLANNER_AGENT_ID || undefined,
  });
  log(`${definition.name}: ${result.action} ${result.agent.id}`);

  const provisioner = await loadProvisionerDefinition();
  const provisionerResult = await provision({
    definition: provisioner,
    baseUrl: env.LIBRECHAT_URL,
    token: env.LIBRECHAT_MANAGEMENT_TOKEN,
    agentId: env.RESOURCE_PROVISIONER_AGENT_ID || undefined,
  });
  log(`${provisioner.name}: ${provisionerResult.action} ${provisionerResult.agent.id}`);

  const platform = await loadPlatformDefinition({
    missionPlannerId: result.agent.id,
    personaCreatorId: personaResult.agent.id,
    researchAgentId: researchResult.agent.id,
  });
  const platformResult = await provision({
    definition: platform,
    baseUrl: env.LIBRECHAT_URL,
    token: env.LIBRECHAT_MANAGEMENT_TOKEN,
    agentId: env.ASLAN_PLATFORM_AGENT_ID || undefined,
  });
  log(`${platform.name}: ${platformResult.action} ${platformResult.agent.id}`);
}

async function main() {
  await provisionAgents();
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(`Provisioning failed: ${error.message}`);
    process.exitCode = 1;
  });
}
