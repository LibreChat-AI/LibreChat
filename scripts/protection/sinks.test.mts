import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import fixture from './sinks.fixture.json' with { type: 'json' };
import { verifyManagedSinks } from './sinks.mts';

test('accepts only mapped withheld routes and allows multiple distinct instances', () => {
  assert.deepEqual(verifyManagedSinks(fixture), { ok: true, checked: 9 });
  const extra = { ...fixture.sinks[4], id: 'tenant-traces-second' };
  assert.deepEqual(verifyManagedSinks({ ...fixture, sinks: [...fixture.sinks, extra] }), {
    ok: true,
    checked: 10,
  });
});

test('rejects unmapped exporters even when the inventory labels them withheld', () => {
  for (const route of ['browser.rum', 'host.otlp.metrics', '__proto__']) {
    const result = verifyManagedSinks({
      ...fixture,
      sinks: [...fixture.sinks, { id: 'unmapped', route, protectedWrite: 'withheld' }],
    });
    assert.deepEqual(result, { ok: false, problems: ['unmapped_sink'] });
  }
});

test('rejects missing routes, duplicate sinks, and stale policy versions', () => {
  assert.deepEqual(verifyManagedSinks({ ...fixture, sinks: fixture.sinks.slice(1) }), {
    ok: false,
    problems: ['missing_route'],
  });
  assert.deepEqual(
    verifyManagedSinks({ ...fixture, sinks: [...fixture.sinks, fixture.sinks[0]] }),
    {
      ok: false,
      problems: ['duplicate_sink'],
    },
  );
  assert.deepEqual(verifyManagedSinks({ ...fixture, policyVersion: 0 }), {
    ok: false,
    problems: ['policy_version_mismatch'],
  });
});

test('the command fails closed without echoing malformed inventory bytes', () => {
  const cli = fileURLToPath(new URL('./sinks.mts', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'managed-sinks-'));
  try {
    const input = join(dir, 'inventory.json');
    writeFileSync(input, 'synthetic-secret-canary');
    const run = spawnSync(process.execPath, [cli, input], { encoding: 'utf8' });
    assert.equal(run.status, 1);
    assert.deepEqual(JSON.parse(run.stdout), { ok: false, problems: ['invalid_inventory'] });
    assert.doesNotMatch(run.stderr, /synthetic-secret-canary/);
    writeFileSync(
      input,
      JSON.stringify({ ...fixture, sinks: [{ ...fixture.sinks[0], route: 'unmapped' }] }),
    );
    const unmapped = spawnSync(process.execPath, [cli, input], { encoding: 'utf8' });
    assert.equal(unmapped.status, 1);
    assert.deepEqual(JSON.parse(unmapped.stdout), {
      ok: false,
      problems: ['unmapped_sink', 'missing_route'],
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('audit or claimed approval never authorizes this release inventory', () => {
  for (const protectedWrite of ['audit_only', 'allowlisted', 'exported']) {
    const [first, ...rest] = fixture.sinks;
    assert.deepEqual(
      verifyManagedSinks({ ...fixture, sinks: [{ ...first, protectedWrite }, ...rest] }),
      { ok: false, problems: ['protected_write_not_withheld'] },
    );
  }
});
