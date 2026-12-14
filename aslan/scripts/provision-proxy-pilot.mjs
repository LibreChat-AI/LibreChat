#!/usr/bin/env node

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { provisionAgent } from './provision-agents.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

async function main() {
  const [metadata, instructions] = await Promise.all([
    readFile(path.join(root, 'agents/proxy-pilot.json'), 'utf8').then(JSON.parse),
    readFile(path.join(root, 'agents/proxy-pilot.md'), 'utf8'),
  ]);
  const result = await provisionAgent({
    definition: { ...metadata, instructions },
    baseUrl: process.env.LIBRECHAT_URL,
    token: process.env.LIBRECHAT_MANAGEMENT_TOKEN,
    agentId: process.env.PROXY_PILOT_AGENT_ID || undefined,
  });
  console.log(`${result.agent.name}: ${result.action} ${result.agent.id}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(`Proxy SDK pilot provisioning failed: ${error.message}`);
    process.exitCode = 1;
  });
}
