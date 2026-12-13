import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { chmod, copyFile, cp, mkdir, open, rm, symlink, writeFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import type { ChildProcess } from 'node:child_process';
import { initializeBrowser } from '../byom/browser.mjs';
import { getAccessToken, requestJson, sendMessage } from '../specs/mock/helpers';

interface Pairing {
  environment: { id: string };
  pairing: { workerId: string; code: string; endpoint: string };
}
interface Message {
  messageId: string;
  isCreatedByUser: boolean;
  unfinished: boolean;
  content?: { tool_call?: { name?: string; output?: string } }[];
}
interface Worker {
  child: ChildProcess;
  environmentId: string;
}

const expectedPlan = {
  personaId: 'provisioning-pilot-persona',
  resourceProvider: 'oxylabs',
  selection: { provider: 'oxylabs', kind: 'residential', target: { asn: 12345 } },
  idempotencyKey: 'provisioning-pilot-selection-v1',
};
const instructions = `# Provisioning pilot workspace

Use the \`provision\` CLI or the \`@aslan/provisioning-sdk\` TypeScript SDK only for providers, discovery, options, resources, operations, events, and pure acquisition plans.

Never call acquisition, reconcile, lifecycle, bind, unbind, or cleanup from scripts. Do not use direct HTTP requests or another SDK to bypass this boundary. A plan is data only: creating or reading it must not create an operation or resource.

After explicit user approval, pass the exact plan object unchanged to native \`acquire_proxy\`. Keep its personaId, resourceProvider, selection, and idempotencyKey exactly as saved. Never treat a plan, provider catalog, discovery response, or options response as proof of acquisition.
`;

async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill('SIGTERM');
  });
}

function numberedJSON(output: string): unknown {
  const lines = output
    .split('\n')
    .map((line) => /^\s*\d+ \| (.*)$/.exec(line)?.[1])
    .filter((line): line is string => line != null);
  expect(lines, 'read_file must return the complete one-line plan').toHaveLength(1);
  return JSON.parse(lines[0]);
}

function quoted(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

test('proxy SDK saves a plan and reader credentials cannot acquire', async ({ page }, testInfo) => {
  await page.context().addInitScript(initializeBrowser);
  const runDir = process.env.BYOM_ACCEPTANCE_DIR!;
  const cli = process.env.BYOM_CODE_CLI!;
  const sdkRoot = process.env.PROVISIONING_SDK_REPO!;
  const provisioningURL = process.env.PROVISIONING_BASE_URL!;
  const readerToken = process.env.PROVISIONING_READER_TOKEN!;
  const workers: Worker[] = [];
  let credentialShim: string | undefined;
  const password = `Acceptance-${randomUUID()}`;
  const email = `pilot-${randomUUID()}@example.com`;
  const registered = await page.request.post('/api/auth/register', {
    data: { email, name: 'Provisioning pilot', password, confirm_password: password },
  });
  expect(registered.ok(), await registered.text()).toBe(true);
  await page.goto('/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByTestId('login-button').click();
  await expect(page).toHaveURL(/\/c\/new/, { timeout: 30_000 });
  const token = await getAccessToken(page);

  async function turn(operation: string, approve = false) {
    const id = new URL(page.url()).pathname.slice(3);
    const before =
      id === 'new'
        ? []
        : await requestJson<Message[]>(page, { path: `/api/messages/${id}`, token });
    const oldIds = new Set(before.map((message) => message.messageId));
    const requestPromise = page.waitForRequest((request) => {
      const pathname = new URL(request.url()).pathname;
      return (
        request.method() === 'POST' &&
        (pathname === '/api/agents/chat' || pathname.startsWith('/api/agents/chat/'))
      );
    });
    const admitted = await sendMessage(page, `BYOM_ACCEPTANCE:${operation}`);
    const request = await requestPromise;
    expect(admitted.ok()).toBe(true);
    expect(request.postDataJSON()).toMatchObject({ codeApprovalMode: 'ask' });
    const { conversationId } = (await admitted.json()) as { conversationId: string };
    if (approve) {
      const reviewPanel = page.locator('#pending-tool-approval-panel');
      await expect(reviewPanel).toBeVisible({ timeout: 30_000 });
      await reviewPanel.getByRole('button', { name: 'Approve', exact: true }).click();
      await reviewPanel.getByRole('button', { name: 'Continue', exact: true }).click();
    }
    let result: Message | undefined;
    await expect
      .poll(
        async () => {
          const messages = await requestJson<Message[]>(page, {
            path: `/api/messages/${conversationId}`,
            token,
          });
          result = messages.find(
            (message) =>
              !oldIds.has(message.messageId) &&
              !message.isCreatedByUser &&
              message.unfinished === false,
          );
          return result != null;
        },
        { timeout: 60_000 },
      )
      .toBe(true);
    await expect(page).toHaveURL(new RegExp(`/c/${conversationId}$`));
    await expect(page.getByTestId('stop-generation-button')).toBeHidden();
    const outputs =
      result!.content?.flatMap((part) =>
        typeof part.tool_call?.output === 'string' ? [part.tool_call.output] : [],
      ) ?? [];
    expect(outputs.length, 'A persisted tool result is required').toBeGreaterThan(0);
    return outputs.join('\n');
  }

  try {
    const paired = await requestJson<Pairing>(page, {
      path: '/api/code-environments/pairings',
      token,
      method: 'POST',
      body: { name: 'Provisioning pilot worker', controlPlaneId: 'native' },
    });
    const directory = path.join(runDir, 'workers', 'pilot');
    const workspace = path.join(directory, 'workspace');
    const tasks = path.join(workspace, 'tasks');
    const packageRoot = path.join(workspace, 'node_modules', '@aslan', 'provisioning-sdk');
    await mkdir(tasks, { recursive: true, mode: 0o700 });
    await mkdir(path.join(packageRoot, 'dist'), { recursive: true, mode: 0o700 });
    await cp(path.join(sdkRoot, 'dist/src'), path.join(packageRoot, 'dist/src'), {
      recursive: true,
    });
    await copyFile(path.join(sdkRoot, 'package.json'), path.join(packageRoot, 'package.json'));
    await cp(
      path.join(sdkRoot, 'node_modules', 'undici'),
      path.join(workspace, 'node_modules', 'undici'),
      { recursive: true },
    );
    await copyFile(path.join(__dirname, 'tasks/plan.ts'), path.join(tasks, 'plan.ts'));
    await copyFile(path.join(__dirname, 'tasks/mutate.ts'), path.join(tasks, 'mutate.ts'));
    await writeFile(path.join(workspace, 'AGENTS.md'), instructions, { mode: 0o600 });
    await writeFile(
      path.join(workspace, 'package.json'),
      JSON.stringify({ private: true, type: 'module' }),
      { mode: 0o600 },
    );
    const packageCLI = path.join(packageRoot, 'dist/src/cli.js');
    await chmod(packageCLI, 0o700);
    const bin = path.join(workspace, 'node_modules', '.bin');
    await mkdir(bin, { recursive: true, mode: 0o700 });
    await symlink('../@aslan/provisioning-sdk/dist/src/cli.js', path.join(bin, 'provision'));
    /** Native SRT filters custom worker variables. This private Node shim supplies the reader
     * environment to both `node tasks/*.ts` and the CLI's `/usr/bin/env node` shebang. */
    credentialShim = path.join(bin, 'node');
    await writeFile(
      credentialShim,
      `#!/bin/sh\nexport PROVISIONING_BASE_URL=${quoted(provisioningURL)}\nexport PROVISIONING_READER_TOKEN=${quoted(readerToken)}\nexec ${quoted(process.execPath)} "$@"\n`,
      { mode: 0o700 },
    );

    const identity = path.join(directory, 'identity.json');
    const env = Object.fromEntries(
      ['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP'].flatMap((key) =>
        process.env[key] ? [[key, process.env[key]!]] : [],
      ),
    );
    const log = await open(path.join(directory, 'worker.log'), 'a', 0o600);
    let child: ChildProcess;
    try {
      const enrollment = spawn(
        process.execPath,
        [
          cli,
          'pair',
          paired.pairing.endpoint,
          paired.pairing.code,
          '--worker-id',
          paired.pairing.workerId,
          '--identity',
          identity,
        ],
        { cwd: directory, env, stdio: ['ignore', log.fd, log.fd] },
      );
      const exit = await new Promise<number | null>((resolve, reject) => {
        const timer = setTimeout(() => {
          enrollment.kill('SIGKILL');
          reject(new Error('Pairing timed out'));
        }, 30_000);
        enrollment.once('error', (error) => {
          clearTimeout(timer);
          reject(error);
        });
        enrollment.once('exit', (code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });
      expect(exit, 'CLI pairing must succeed').toBe(0);
      child = spawn(
        process.execPath,
        [
          cli,
          'run',
          '--worker-dir',
          workspace,
          '--allow-workspace-writes',
          '--allow-workspace-commands',
        ],
        {
          cwd: directory,
          env: {
            ...env,
            PATH: [bin, env.PATH].filter(Boolean).join(':'),
            LIBRECHAT_CODE_IDENTITY_FILE: identity,
            LIBRECHAT_CODE_COMMAND_ALLOWED_DOMAINS: '127.0.0.1',
            PROVISIONING_BASE_URL: provisioningURL,
            PROVISIONING_READER_TOKEN: readerToken,
          },
          stdio: ['ignore', log.fd, log.fd],
        },
      );
    } finally {
      await log.close();
    }
    const worker = { child: child!, environmentId: paired.environment.id };
    workers.push(worker);
    await expect
      .poll(
        async () => {
          const status = await requestJson<{ status: string; sandboxProfile?: string }>(page, {
            path: `/api/code-environments/${worker.environmentId}/status`,
            token,
          });
          return status.status === 'ready' ? status.sandboxProfile : status.status;
        },
        { timeout: 30_000 },
      )
      .toBe('anthropic-srt');

    const agent = await requestJson<{ id: string }>(page, {
      path: '/api/agents',
      token,
      method: 'POST',
      body: {
        name: 'Provisioning SDK pilot',
        provider: 'Acceptance',
        model: 'acceptance',
        instructions: 'Follow AGENTS.md and run exactly the requested tool.',
        tools: ['execute_code'],
        stateful_code_sessions: true,
        stateful_code_environment: 'conversation',
        code_environment_id: worker.environmentId,
      },
    });
    await page.goto(`/c/new?agent_id=${encodeURIComponent(agent.id)}`);
    await expect(page.getByTestId('code-approval-mode')).toContainText('Ask before changes', {
      timeout: 30_000,
    });

    const workspaceInstructions = await turn('readInstructions');
    expect(workspaceInstructions).toContain('pure acquisition plans');
    expect(workspaceInstructions).toContain('Never call acquisition, reconcile, lifecycle');
    expect(workspaceInstructions).toContain(
      'exact plan object unchanged to native `acquire_proxy`',
    );

    const providers = await turn('providers', true);
    for (const provider of ['byteful', 'oxylabs', 'decodo']) {
      expect(providers).toContain(`"${provider}"`);
    }

    const planned = await turn('plan', true);
    expect(planned).toContain('"path":"tasks/plan.json"');
    expect(planned).toContain('"acquired":false');
    expect(planned).toContain('[exit code: 0]');
    const persisted = await turn('readPlan');
    expect(numberedJSON(persisted)).toEqual(expectedPlan);

    const denied = await turn('mutate', true);
    expect(denied).toContain('"code":"read_only_credential"');
    expect(denied).toContain('"acquired":false');
    expect(denied).toContain('"resourceCount":0');
    expect(denied).toContain('[exit code: 0]');

    await testInfo.attach('provisioning-pilot', {
      body: JSON.stringify({
        workspaceInstructionsRead: true,
        providers: ['byteful', 'oxylabs', 'decodo'],
        sdkPlanPersisted: true,
        denial: 'read_only_credential',
        acquiredResources: 0,
      }),
      contentType: 'application/json',
    });
  } finally {
    try {
      for (const worker of workers) await stop(worker.child);
    } finally {
      if (credentialShim) await rm(credentialShim, { force: true });
    }
  }
});
