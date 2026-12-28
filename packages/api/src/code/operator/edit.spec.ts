import yaml from 'js-yaml';
import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { ConfigEditError, describeChange, editSessions } from './edit';

const next = {
  allowedEnvironments: ['user'],
  principalWorkers: { enabled: true },
};

function sessionsOf(source: string): unknown {
  const root = yaml.load(source) as {
    endpoints: { agents: { statefulCodeSessions: unknown } };
  };
  return root.endpoints.agents.statefulCodeSessions;
}

/** Lines of `before` that are gone from `after`. */
function lost(before: string, after: string): string[] {
  const kept = new Set(after.split('\n'));
  return before.split('\n').filter((line) => !kept.has(line));
}

describe('editSessions', () => {
  it.each([
    ['only a version', 'version: 1.3.0\n'],
    ['no newline at the end', 'version: 1.3.0'],
    [
      'other endpoints',
      'version: 1.3.0\nendpoints:\n  # mine\n  custom: []   # none\ncache: true\n',
    ],
    ['endpoints without a value', 'version: 1.3.0\nendpoints:\ncache: true\n'],
    [
      'agents with settings and wide indentation',
      'version: 1.3.0\nendpoints:\n    agents:\n        # keep\n        recursionLimit: 50\n\ncache: "true"\n',
    ],
    ['agents without a value', 'version: 1.3.0\nendpoints:\n  agents: # later\ncache: true\n'],
  ])('adds the block and keeps every line: %s', (_name, source) => {
    const result = editSessions(source, next);
    expect(sessionsOf(result)).toEqual(next);
    expect(lost(source, result)).toEqual([]);
    expect(editSessions(result, next)).toBe(result);
  });

  it('changes an existing block and keeps its comments and everything after it', () => {
    const source = [
      'version: 1.3.0',
      'endpoints:',
      '  agents:',
      '    statefulCodeSessions:',
      '      # who shares',
      '      allowedEnvironments: ["user"] # one',
      '      environments:',
      '        # ours',
      '        - id: managed',
      '          name: "Managed"',
      '          type: managed',
      '          baseURL: ${CODE_URL}',
      '',
      '          # still inside',
      '    # after',
      '    recursionLimit: 50',
      '',
    ].join('\n');
    const environments = [
      { id: 'managed', name: 'Managed', type: 'managed', baseURL: '${CODE_URL}' },
      { id: 'mine', name: 'Mine' },
    ];
    const result = editSessions(source, { ...next, environments });
    expect(sessionsOf(result)).toEqual({ ...next, environments });
    expect(lost(source, result)).toEqual([]);
  });

  it('keeps Windows line endings', () => {
    const result = editSessions('version: 1.3.0\r\ncache: true\r\n', next);
    expect(result.replace(/\r\n/g, '')).not.toContain('\n');
    expect(sessionsOf(result)).toEqual(next);
  });

  it.each([
    ['one-line settings', 'version: 1.3.0\nendpoints: { agents: { recursionLimit: 5 } }\n'],
    [
      'a shared block',
      'version: 1.3.0\nendpoints:\n  agents: &shared\n    recursionLimit: 5\n  other: *shared\n',
    ],
    ['a value instead of settings', 'version: 1.3.0\nendpoints: nothing\n'],
  ])('refuses rather than guess: %s', (_name, source) => {
    expect(() => editSessions(source, next)).toThrow(ConfigEditError);
  });
});

it('describes only the changed lines', () => {
  expect(describeChange('a\nb\nc\nd\n', 'a\nb\nx\nd\n')).toEqual([
    '  a',
    '  b',
    '- c',
    '+ x',
    '  d',
    '  ',
  ]);
});

it('adds the block to the example file without touching another line', () => {
  const source = readFileSync(resolve(__dirname, '../../../../../librechat.example.yaml'), 'utf8');
  const result = editSessions(source, next);
  expect(sessionsOf(result)).toEqual(next);
  expect(describeChange(source, result).filter((line) => line.startsWith('- '))).toEqual([]);
  expect(editSessions(result, next)).toBe(result);
});
