import { scheduleReason, SCHEDULE_AGENT_LABEL } from 'librechat-data-provider';
import { buildApprovalPreview, buildApprovalPreviews } from '../approval';

describe('buildApprovalPreview', () => {
  test('shows named action arguments instead of an empty command', () => {
    const preview = buildApprovalPreview({
      name: 'bash_tool',
      source: 'librechat_code',
      tool_call_id: 'action-1',
      arguments: { environmentAction: 'typecheck', timeoutMs: 120000 },
    });
    expect(preview.kind).toBe('generic');
    expect(JSON.parse(preview.body)).toEqual({ environmentAction: 'typecheck', timeoutMs: 120000 });
  });
  test('shows the exact effective command and reveals bidi control characters', () => {
    const preview = buildApprovalPreview({
      name: 'bash_tool',
      source: 'librechat_code',
      tool_call_id: 'call-1',
      arguments: { command: 'git status\u202etest', workspace: 'librechat' },
    });

    expect(preview).toMatchObject({
      kind: 'command',
      toolName: 'bash_tool',
      workspace: 'librechat',
      body: 'git status\\u202etest',
      truncated: false,
    });
  });

  test('names the folder a command starts in, with its controls revealed', () => {
    const command = (cwd?: string) =>
      buildApprovalPreview({
        name: 'bash_tool',
        source: 'librechat_code',
        tool_call_id: 'call-1',
        arguments: { command: 'npm run clean', ...(cwd != null && { cwd }) },
      });

    expect(command('workspace/packages/api').folder).toBe('workspace/packages/api');
    expect(command('docs\u202eipa\nx').folder).toBe('docs\\u202eipa\\u000ax');
    expect(command()).not.toHaveProperty('folder');
    expect(command('')).not.toHaveProperty('folder');
    expect(command('a'.repeat(2000))).toMatchObject({ truncated: true });
  });

  test('renders ordered edit replacements as proposals', () => {
    const preview = buildApprovalPreview({
      name: 'edit_file',
      source: 'librechat_code',
      tool_call_id: 'call-1',
      arguments: {
        path: 'src/index.ts',
        edits: [
          { old_text: 'one', new_text: 'two' },
          { old_text: '', new_text: 'three' },
        ],
      },
    });

    expect(preview.target).toBe('src/index.ts');
    expect(JSON.parse(preview.body)).toEqual([
      { old_text: 'one', new_text: 'two' },
      { old_text: '', new_text: 'three' },
    ]);
  });

  test('does not classify an MCP-qualified coding name as a built-in', () => {
    const preview = buildApprovalPreview({
      name: 'filesystem__create_file',
      tool_call_id: 'call-1',
      arguments: { path: 'outside.txt', content: 'data' },
    });

    expect(preview.kind).toBe('generic');
    expect(preview.toolName).toBe('filesystem__create_file');
    expect(preview.body).toContain('"path": "outside.txt"');
  });

  test('does not specialize a same-name tool without native server provenance', () => {
    const preview = buildApprovalPreview({
      name: 'create_file',
      tool_call_id: 'call-1',
      arguments: { path: 'outside.txt', content: 'data' },
    });

    expect(preview.kind).toBe('generic');
    expect(preview.target).toBeUndefined();
    expect(preview.body).toContain('"path": "outside.txt"');
  });

  test('bounds an initially rendered preview by line count and character count', () => {
    const preview = buildApprovalPreview({
      name: 'create_file',
      source: 'librechat_code',
      tool_call_id: 'call-1',
      arguments: { path: 'large.txt', content: `${'x'.repeat(20_000)}\n${'line\n'.repeat(250)}` },
    });

    expect(preview.truncated).toBe(true);
    expect(preview.body.length).toBeLessThanOrEqual(16 * 1024);
    expect(preview.body.split('\n')).toHaveLength(1);
  });

  test('bounds the aggregate initial preview for a large approval batch', () => {
    const previews = buildApprovalPreviews(
      Array.from({ length: 8 }, (_, index) => ({
        name: 'create_file',
        source: 'librechat_code' as const,
        tool_call_id: `call-${index}`,
        arguments: { path: `${index}.txt`, content: 'x'.repeat(16 * 1024) },
      })),
    );

    expect(
      previews.reduce(
        (total, preview) =>
          total +
          preview.toolName.length +
          (preview.description?.length ?? 0) +
          preview.body.length +
          (preview.target?.length ?? 0),
        0,
      ),
    ).toBeLessThanOrEqual(64 * 1024);
    expect(previews[previews.length - 1]).toMatchObject({ body: '', truncated: true });
  });

  test('applies the visible cap after expanding hidden control characters', () => {
    const preview = buildApprovalPreview({
      name: 'create_file',
      source: 'librechat_code',
      tool_call_id: 'call-1',
      arguments: { path: 'controls.txt', content: '\u202e'.repeat(16 * 1024) },
    });

    expect(preview.body.length).toBeLessThanOrEqual(16 * 1024);
    expect(preview.truncated).toBe(true);
  });

  test('reveals and bounds hostile file targets inside the total preview budget', () => {
    const preview = buildApprovalPreview({
      name: 'create_file',
      source: 'librechat_code',
      tool_call_id: 'call-1',
      arguments: {
        path: `spoof\nname\u202ets/${'nested/'.repeat(300)}`,
        content: 'x'.repeat(16 * 1024),
      },
    });

    expect(preview.target).not.toContain('\n');
    expect(preview.target).toContain('\\u000a');
    expect(preview.target?.length).toBeLessThanOrEqual(1024);
    expect((preview.target?.length ?? 0) + preview.body.length).toBeLessThanOrEqual(16 * 1024);
    expect(preview.truncated).toBe(true);
  });

  test('reveals and bounds generic tool labels and descriptions', () => {
    const preview = buildApprovalPreview({
      name: `run\nspoof\u061c\u200e\u200f\u206a${'x'.repeat(500)}`,
      description: `explain\r\u0085${'y'.repeat(2000)}`,
      tool_call_id: 'call-1',
      arguments: { value: 'safe' },
    });

    expect(preview.toolName).toContain('\\u000a');
    expect(preview.toolName).toContain('\\u061c');
    expect(preview.toolName).toContain('\\u200e');
    expect(preview.toolName).toContain('\\u200f');
    expect(preview.toolName).toContain('\\u206a');
    expect(preview.toolName).not.toContain('\n');
    expect(preview.toolName.length).toBeLessThanOrEqual(256);
    expect(preview.description).toContain('\\u000d');
    expect(preview.description).toContain('\\u0085');
    expect(preview.description?.length).toBeLessThanOrEqual(1024);
    expect(preview.truncated).toBe(true);
  });

  describe('writes to a skill', () => {
    const edit = (args: Record<string, unknown>) =>
      buildApprovalPreview({
        name: 'edit_file',
        source: 'librechat_code',
        tool_call_id: 'call-1',
        arguments: { path: 'skills/notes/SKILL.md', ...args },
      });

    test('names the skill and shows each replacement as removed and added rows', () => {
      const preview = edit({
        edits: [
          { old_text: 'Use bullets.\nKeep it short.', new_text: 'Use numbered steps.\n' },
          { old_text: '-- note', new_text: '++ note' },
        ],
      });

      expect(preview).toMatchObject({
        kind: 'edit',
        skill: 'notes',
        description: 'Use numbered steps.',
        target: 'skills/notes/SKILL.md',
      });
      expect(preview.body).toBe(
        [
          '@@',
          '-Use bullets.',
          '-Keep it short.',
          '+Use numbered steps.',
          '@@',
          '--- note',
          '+++ note',
        ].join('\n'),
      );
    });

    test('reads one old_text and new_text pair, and edits sent as JSON text', () => {
      const pair = edit({ old_text: 'one', new_text: 'two', title: 'Update the count' });
      expect(pair.description).toBe('Update the count');
      const text = edit({
        edits: JSON.stringify([JSON.stringify({ old_text: 'one', new_text: 'two' })]),
      });
      expect(pair.body).toBe('@@\n-one\n+two');
      expect(text.body).toBe(pair.body);
    });

    test('shows the content of a created skill file as added rows', () => {
      const preview = buildApprovalPreview({
        name: 'create_file',
        source: 'librechat_code',
        tool_call_id: 'call-1',
        arguments: { path: 'skills/notes/references/guide.md', content: '# Guide\nBe brief.' },
      });

      expect(preview).toMatchObject({ kind: 'create', skill: 'notes' });
      expect(preview.body).toBe('@@\n+# Guide\n+Be brief.');
    });

    test('reveals hidden controls in the diff, as it does in any other preview', () => {
      expect(edit({ old_text: 'a', new_text: 'b\u202ec' }).body).toContain('+b\\u202ec');
    });

    test('keeps the argument preview, with its flag, for an edit that replaces every match', () => {
      const preview = edit({ old_text: 'one', new_text: 'two', replace_all: true });

      expect(preview.skill).toBeUndefined();
      expect(preview.body).toContain('"replace_all": true');
      /* Rows drop a final newline, so an edit that only removes one would read as no change. */
      expect(edit({ old_text: 'Be brief.\n', new_text: 'Be brief.' }).body).toContain(
        '"old_text": "Be brief.\\n"',
      );
    });

    test('keeps the argument preview, with its flag, for a create that overwrites a file', () => {
      const preview = buildApprovalPreview({
        name: 'create_file',
        source: 'librechat_code',
        tool_call_id: 'call-1',
        arguments: { path: 'skills/notes/SKILL.md', content: 'Be brief.', overwrite: true },
      });

      expect(preview.skill).toBeUndefined();
      expect(preview.body).toContain('"overwrite": true');
    });

    test('keeps the generic preview when no replacement can be read', () => {
      const preview = edit({});

      expect(preview.skill).toBeUndefined();
      expect(preview.body).toContain('"path": "skills/notes/SKILL.md"');
    });
  });
});

describe('a proposed schedule', () => {
  const propose = (args: Record<string, unknown>) =>
    buildApprovalPreview({ name: 'create_schedule', tool_call_id: 'call-1', arguments: args });

  test('shows its name, prompt and time', () => {
    const preview = propose({ name: 'Check', prompt: 'Check\u202e again', in_minutes: 5 });
    expect(preview).toMatchObject({
      kind: 'schedule',
      target: 'Check',
      body: 'Check\\u202e again',
      schedule: { minutes: 5, here: false },
    });
  });

  test('is never cut, whatever its length, its lines or the rest of the batch', () => {
    const prompt = `${'line\n'.repeat(400)}${'x'.repeat(29_000)}END`;
    const request = {
      name: 'create_schedule',
      tool_call_id: 'call-1',
      arguments: { name: 'Check', prompt, in_minutes: 5 },
    };
    const noise = {
      name: 'other',
      tool_call_id: 'call-0',
      arguments: { text: 'y'.repeat(20_000) },
    };
    const previews = buildApprovalPreviews([noise, noise, noise, noise, noise, request, request]);
    for (const preview of previews.slice(-2)) {
      expect(preview).toMatchObject({ target: 'Check', body: prompt, truncated: false });
    }
  });

  test('takes the name of its agent from the description, and no other text', () => {
    const args = { name: 'Check', prompt: 'Check again', in_minutes: 5 };
    const describe = (description: string) =>
      buildApprovalPreview({
        name: 'create_schedule',
        tool_call_id: 'call-1',
        arguments: args,
        description,
      });
    const named = describe(`${SCHEDULE_AGENT_LABEL}Release\u202e helper`);
    expect(named).toMatchObject({ agent: 'Release\\u202e helper', description: undefined });
    expect(named.days).toBeUndefined();
    for (const days of [1, 90]) {
      expect(describe(scheduleReason('Ends within 5 days. Agent: X', days))).toMatchObject({
        days,
        agent: 'Ends within 5 days. Agent: X',
      });
    }
    expect(describe('Policy says so')).toMatchObject({ description: 'Policy says so' });
    expect(describe('Policy says so').agent).toBeUndefined();
  });

  test('falls back to the raw arguments for a call it cannot show in full', () => {
    const args = { name: 'Check', prompt: 'Check again', in_minutes: 5, extra: 'hidden' };
    const preview = propose(args);
    expect(preview).toMatchObject({ kind: 'generic' });
    expect(preview.schedule).toBeUndefined();
    expect(JSON.parse(preview.body)).toEqual(args);
  });
});
