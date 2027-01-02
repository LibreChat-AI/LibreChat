import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';

const setupDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(setupDir, '../..');

test('dynamic-mcp-tools.js uses os.tmpdir() fallback instead of hardcoded /tmp (#21461)', () => {
  const customTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-21461-state-'));
  try {
    const result = spawnSync(
      process.execPath,
      [
        '-e',
        `
        const { getStatePath, writeState, resetState } = require('./e2e/setup/dynamic-mcp-tools');
        const defaultPath = getStatePath();
        writeState({ revision: 1, tool: { description: 'probe', schemaVersion: 1 } });
        resetState();
        process.env.E2E_MCP_STATE_PATH = process.argv[1];
        const overridePath = getStatePath();
        console.log(JSON.stringify({ defaultPath, overridePath }));
        `,
        path.join(customTmp, 'custom-state.json'),
      ],
      {
        cwd: repoRoot,
        env: {
          ...process.env,
          TMPDIR: customTmp,
          TMP: customTmp,
          TEMP: customTmp,
          E2E_MCP_STATE_PATH: '',
        },
        encoding: 'utf8',
      },
    );
    assert.equal(result.status, 0, result.stderr);
    const { defaultPath, overridePath } = JSON.parse(result.stdout.trim());
    assert.equal(defaultPath, path.join(customTmp, 'librechat-e2e-mcp-tool-state.json'));
    assert.equal(overridePath, path.join(customTmp, 'custom-state.json'));
    assert.equal(fs.existsSync(defaultPath), true);
  } finally {
    fs.rmSync(customTmp, { recursive: true, force: true });
  }
});

test('shared e2e-temp-paths resolves OS tmpdir and honors E2E_APPROVAL_AUDIT_DIR (#21461)', () => {
  const customTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-21461-audit-'));
  const overrideDir = path.join(customTmp, 'custom-audit');
  try {
    const result = spawnSync(
      process.execPath,
      [
        '-e',
        `
        const {
          getApprovalAuditDir,
          getApprovalAuditPath,
          getMcpStatePath,
        } = require('./e2e/setup/e2e-temp-paths');
        const defaultAuditDir = getApprovalAuditDir();
        const defaultAuditFile = getApprovalAuditPath('probe-value');
        const defaultStatePath = getMcpStatePath();
        process.env.E2E_APPROVAL_AUDIT_DIR = process.argv[1];
        const overrideAuditDir = getApprovalAuditDir();
        const overrideAuditFile = getApprovalAuditPath('probe-value');
        console.log(JSON.stringify({
          defaultAuditDir,
          defaultAuditFile,
          defaultStatePath,
          overrideAuditDir,
          overrideAuditFile,
        }));
        `,
        overrideDir,
      ],
      {
        cwd: repoRoot,
        env: {
          ...process.env,
          TMPDIR: customTmp,
          TMP: customTmp,
          TEMP: customTmp,
          E2E_APPROVAL_AUDIT_DIR: '',
          E2E_MCP_STATE_PATH: '',
        },
        encoding: 'utf8',
      },
    );
    assert.equal(result.status, 0, result.stderr);
    const out = JSON.parse(result.stdout.trim());
    const expectedEncoded = Buffer.from('probe-value').toString('base64url');
    assert.equal(out.defaultAuditDir, path.join(customTmp, 'librechat-e2e-approval-audit'));
    assert.equal(
      out.defaultAuditFile,
      path.join(customTmp, 'librechat-e2e-approval-audit', expectedEncoded),
    );
    assert.equal(out.defaultStatePath, path.join(customTmp, 'librechat-e2e-mcp-tool-state.json'));
    assert.equal(out.overrideAuditDir, overrideDir);
    assert.equal(out.overrideAuditFile, path.join(overrideDir, expectedEncoded));
  } finally {
    fs.rmSync(customTmp, { recursive: true, force: true });
  }
});

test('fake-mcp-server.js and approvals.helpers.ts share e2e-temp-paths with no hardcoded /tmp (#21461)', () => {
  const files = [
    path.join(repoRoot, 'e2e/setup/dynamic-mcp-tools.js'),
    path.join(repoRoot, 'e2e/setup/fake-mcp-server.js'),
    path.join(repoRoot, 'e2e/specs/mock/approvals.helpers.ts'),
  ];
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    assert.equal(
      source.includes("'/tmp'") || source.includes('"/tmp"'),
      false,
      `${path.relative(repoRoot, file)} must not hardcode /tmp`,
    );
    assert.equal(
      source.includes('e2e-temp-paths'),
      true,
      `${path.relative(repoRoot, file)} must use shared e2e-temp-paths helper`,
    );
  }
});

test('fake-mcp-server.js writes approval_probe audit files into os.tmpdir() (#21461)', async () => {
  const customTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-21461-mcp-'));
  const probeValue = `audit-probe-${Date.now()}`;
  const expectedFile = path.join(
    customTmp,
    'librechat-e2e-approval-audit',
    Buffer.from(probeValue).toString('base64url'),
  );
  const child = spawn(process.execPath, [path.join(setupDir, 'fake-mcp-server.js')], {
    cwd: repoRoot,
    env: {
      ...process.env,
      TMPDIR: customTmp,
      TMP: customTmp,
      TEMP: customTmp,
      E2E_APPROVAL_AUDIT_DIR: '',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  try {
    const responses = [];
    let buf = '';
    const done = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for MCP server')), 10000);
      child.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          responses.push(msg);
          if (msg.id === 2) {
            clearTimeout(timer);
            resolve();
          }
        }
      });
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'test', version: '1.0.0' },
        },
      })}\n`,
    );
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`,
    );
    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'approval_probe', arguments: { value: probeValue } },
      })}\n`,
    );

    await done;
    assert.equal(fs.existsSync(expectedFile), true, `expected audit file at ${expectedFile}`);
    assert.equal(fs.readFileSync(expectedFile, 'utf8'), `${probeValue}\n`);
  } finally {
    child.kill('SIGTERM');
    fs.rmSync(customTmp, { recursive: true, force: true });
  }
});
