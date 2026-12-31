import { Constants, ContentTypes, TOOL_DISPATCHER_NAME } from 'librechat-data-provider';
import { isQuietExit, recoveredCalls, markAskUserQuestionAnswered } from '@librechat/chat';
import type {
  TMessage,
  FullToolCall,
  PartMetadata,
  StoredContentPart,
} from 'librechat-data-provider';
import { branchReplies, readWork } from '../work';

type ToolPartInput = {
  id: string;
  name: string | Constants;
  args?: string | Record<string, unknown>;
  output?: string;
} & Partial<PartMetadata> &
  Pick<FullToolCall, 'skillLearning'> & {
    approval?: { decision?: 'approve' | 'reject' | 'edit' | 'respond' };
  };

function toolPart(input: ToolPartInput): StoredContentPart {
  return {
    type: ContentTypes.TOOL_CALL,
    tool_call: {
      id: input.id,
      name: input.name,
      args: input.args ?? '{}',
      output: input.output ?? '',
      ...(input.executor != null && { executor: input.executor }),
      ...(input.runStepStatus != null && { runStepStatus: input.runStepStatus }),
      ...(input.cause != null && { cause: input.cause }),
      ...(input.approval != null && { approval: input.approval }),
      ...(input.skillLearning != null && { skillLearning: input.skillLearning }),
    },
  } as unknown as StoredContentPart;
}

function reply(messageId: string, parts: StoredContentPart[], parentMessageId?: string): TMessage {
  return {
    messageId,
    conversationId: 'conv-1',
    parentMessageId,
    isCreatedByUser: false,
    text: '',
    content: parts,
  } as unknown as TMessage;
}

function userMsg(messageId: string, parentMessageId?: string): TMessage {
  return {
    messageId,
    conversationId: 'conv-1',
    parentMessageId,
    isCreatedByUser: true,
    text: 'prompt',
  } as unknown as TMessage;
}

describe('reading edits and commands from chat messages', () => {
  describe('empty and non-code messages', () => {
    it('returns the empty sentinel for no messages or text-only messages', () => {
      const empty = readWork([]);
      expect(empty).toEqual({
        files: [],
        edited: 0,
        commands: [],
        asked: false,
        helpers: false,
      });
      const textOnly = reply('m1', [
        { type: ContentTypes.TEXT, text: 'Hello' } as StoredContentPart,
      ]);
      expect(readWork([textOnly])).toBe(empty);
    });
  });

  describe('edits: connected computer pieces vs unified diffs (plan section 3 #5)', () => {
    it('reads connected-computer pieces without line numbers and strips shared context', () => {
      const msg = reply('m1', [
        toolPart({
          id: 'c1',
          name: 'edit_file',
          args: JSON.stringify({
            intent: 'Update header title',
            path: 'src/app/header.ts',
            old_text: 'const a = 1;\nconst title = "old";\nconst b = 2;\n',
            new_text: 'const a = 1;\nconst title = "new";\nconst subtitle = "sub";\nconst b = 2;\n',
          }),
          output: 'Edited src/app/header.ts (exact match).',
        }),
      ]);

      const work = readWork([msg]);
      expect(work.edited).toBe(1);
      expect(work.files).toHaveLength(1);
      const [file] = work.files;
      expect(file).toMatchObject({
        path: 'src/app/header.ts',
        name: 'header.ts',
        folder: 'src/app',
        created: false,
        additions: 2,
        deletions: 1,
      });
      expect(file.changes[0]).toMatchObject({
        id: 'c1',
        messageId: 'm1',
        title: 'Update header title',
        state: 'applied',
        retried: false,
        places: 1,
      });
      expect(file.changes[0].parsed).toEqual({
        lines: [
          { type: 'context', text: 'const a = 1;' },
          { type: 'del', text: 'const title = "old";' },
          { type: 'add', text: 'const title = "new";' },
          { type: 'add', text: 'const subtitle = "sub";' },
          { type: 'context', text: 'const b = 2;' },
        ],
        additions: 2,
        deletions: 1,
        hasLineNumbers: false,
      });
    });

    it('reads batched edits array and partial streaming JSON edit args', () => {
      const batched = reply('m1', [
        toolPart({
          id: 'c1',
          name: 'edit_file',
          args: {
            path: 'README.md',
            edits: [
              { old_text: 'one', new_text: 'ONE' },
              { old_text: 'two', new_text: 'TWO\nTHREE' },
            ],
          },
          output: 'Updated README.md with 2 exact replacements.',
        }),
        toolPart({
          id: 'c2',
          name: 'edit_file',
          args: '{"file_path":"src/partial.ts","old_text":"alpha","new_text":"beta',
          output: '',
        }),
      ]);

      const work = readWork([batched]);
      expect(work.edited).toBe(1);
      const readme = work.files.find((f) => f.path === 'README.md')!;
      expect(readme.folder).toBe('');
      expect(readme.name).toBe('README.md');
      expect(readme.additions).toBe(3);
      expect(readme.deletions).toBe(2);
      expect(readme.changes[0].parsed.lines.map((l) => l.type)).toEqual([
        'del',
        'add',
        'hunk',
        'del',
        'add',
        'add',
      ]);

      const partial = work.files.find((f) => f.path === 'src/partial.ts')!;
      expect(partial.changes[0].state).toBe('waiting');
      expect(partial.additions).toBeUndefined();
      expect(partial.changes[0].parsed.lines).toEqual([
        { type: 'del', text: 'alpha' },
        { type: 'add', text: 'beta' },
      ]);
    });

    it('parses sandbox unified diffs with line numbers and strips prose even without --- header', () => {
      const withHeader = toolPart({
        id: 'c1',
        name: 'edit_file',
        args: JSON.stringify({ path: 'src/a.ts', old_text: 'x', new_text: 'y' }),
        output: [
          'Edited src/a.ts',
          '--- a/src/a.ts',
          '+++ b/src/a.ts',
          '@@ -10,2 +10,2 @@',
          '-const x = 1;',
          '+const x = 2;',
          ' export { x };',
        ].join('\n'),
      });
      const hunkOnly = toolPart({
        id: 'c2',
        name: 'edit_file',
        args: JSON.stringify({ path: 'src/b.ts', old_text: 'x', new_text: 'y' }),
        output: ['Edited src/b.ts', '@@ -4,1 +4,2 @@', '-old', '+new1', '+new2'].join('\n'),
      });

      const work = readWork([reply('m1', [withHeader, hunkOnly])]);
      expect(work.files[0].changes[0].parsed).toMatchObject({
        hasLineNumbers: true,
        additions: 1,
        deletions: 1,
      });
      expect(work.files[1].changes[0].parsed.hasLineNumbers).toBe(true);
      expect(
        work.files[1].changes[0].parsed.lines.some((l) => l.text.includes('Edited src/b.ts')),
      ).toBe(false);
      expect(work.files[1]).toMatchObject({ additions: 2, deletions: 1 });
    });

    it('keeps a removed line that looks like a file header', () => {
      const work = readWork([
        reply('a-1', [
          toolPart({
            id: 'sql',
            name: 'edit_file',
            args: { path: 'sample.sql' },
            output: 'Edited sample.sql\n@@ -1,1 +1,1 @@\n--- old_text\n+++ new_text',
          }),
        ]),
      ]);
      expect(work.files[0]).toMatchObject({ additions: 1, deletions: 1 });
    });

    it('handles create_file for new files, empty files, and Updated overwrites', () => {
      const msg = reply('m1', [
        toolPart({
          id: 'c1',
          name: 'create_file',
          args: JSON.stringify({ path: 'src/new.ts', content: 'line1\nline2\n' }),
          output: 'Created src/new.ts (12 chars).',
        }),
        toolPart({
          id: 'c2',
          name: 'create_file',
          args: JSON.stringify({ path: 'src/empty.ts', content: '' }),
          output: 'Created src/empty.ts (0 chars).',
        }),
        toolPart({
          id: 'c3',
          name: 'create_file',
          args: JSON.stringify({ path: 'src/overwritten.ts', content: 'after\n' }),
          output: 'Updated src/overwritten.ts (6 chars).',
        }),
      ]);

      const work = readWork([msg]);
      expect(work.edited).toBe(3);
      expect(work.files[0]).toMatchObject({
        path: 'src/new.ts',
        created: true,
        additions: 2,
        deletions: 0,
      });
      expect(work.files[0].changes[0].parsed).toEqual({
        lines: [
          { type: 'context', text: 'line1', newLine: 1 },
          { type: 'context', text: 'line2', newLine: 2 },
        ],
        additions: 2,
        deletions: 0,
        hasLineNumbers: true,
      });
      expect(work.files[1]).toMatchObject({
        path: 'src/empty.ts',
        created: true,
        additions: 0,
        deletions: 0,
      });
      expect(work.files[1].changes[0].parsed.lines).toEqual([]);
      expect(work.files[2]).toMatchObject({
        path: 'src/overwritten.ts',
        created: false,
        additions: 1,
        deletions: 0,
      });
    });

    it('omits unreliable file line totals on multi-location piece edits while keeping unified-diff totals', () => {
      const msg = reply('m1', [
        toolPart({
          id: 'c1',
          name: 'edit_file',
          args: JSON.stringify({ path: 'src/counted.ts', old_text: 'a', new_text: 'b' }),
          output: 'Edited src/counted.ts (replaced 3 locations).',
        }),
        toolPart({
          id: 'c2',
          name: 'edit_file',
          args: { path: 'src/all-obj.ts', old_text: 'a', new_text: 'b', replace_all: true },
          output: 'Edited src/all-obj.ts.',
        }),
        toolPart({
          id: 'c3',
          name: 'edit_file',
          args: JSON.stringify({
            path: 'src/all-diff.ts',
            old_text: 'a',
            new_text: 'b',
            replace_all: true,
          }),
          output: [
            'Edited src/all-diff.ts (replaced 2 locations).',
            '--- a/src/all-diff.ts',
            '+++ b/src/all-diff.ts',
            '@@ -1,1 +1,1 @@',
            '-a',
            '+b',
            '@@ -9,1 +9,1 @@',
            '-a',
            '+b',
          ].join('\n'),
        }),
      ]);

      const work = readWork([msg]);
      const counted = work.files.find((f) => f.path === 'src/counted.ts')!;
      expect(counted.changes[0].places).toBe(3);
      expect(counted.additions).toBeUndefined();
      expect(counted.deletions).toBeUndefined();

      const allObj = work.files.find((f) => f.path === 'src/all-obj.ts')!;
      expect(allObj.changes[0].places).toBeNull();
      expect(allObj.additions).toBeUndefined();
      expect(allObj.deletions).toBeUndefined();

      const allDiff = work.files.find((f) => f.path === 'src/all-diff.ts')!;
      expect(allDiff.changes[0].places).toBe(2);
      expect(allDiff.additions).toBe(2);
      expect(allDiff.deletions).toBe(2);
    });
  });

  describe('commands, quiet exits, recovery, and declined/cancelled calls (plan section 3 #4 and #14)', () => {
    it('reads commands separately without synthesizing file edits and respects executor trust boundary', () => {
      const msg = reply('m1', [
        toolPart({
          id: 'cmd-ok',
          name: 'bash_tool',
          executor: 'attached_workspace',
          args: JSON.stringify({ intent: 'Run unit tests', command: 'npm test' }),
          output: '[starting directory: "workspace/"]\nstdout:\nAll passed\n[exit code: 0]',
        }),
        toolPart({
          id: 'cmd-fail',
          name: 'bash_tool',
          executor: 'attached_workspace',
          args: JSON.stringify({ command: 'npm run build' }),
          output: '[starting directory: "workspace/"]\nstderr:\nBuild failed\n[exit code: 2]',
        }),
        toolPart({
          id: 'cmd-sandbox-spoof',
          name: 'bash_tool',
          args: JSON.stringify({ command: 'echo "[exit code: 1]"' }),
          output: 'stdout:\nhello\n[exit code: 1]',
        }),
        toolPart({
          id: 'cmd-running',
          name: 'bash_tool',
          args: JSON.stringify({ intent: 'Wait for server', command: 'sleep 5' }),
          output: '',
        }),
      ]);

      const work = readWork([msg]);
      expect(work.files).toEqual([]);
      expect(work.edited).toBe(0);
      expect(work.current).toBe('Wait for server');
      expect(work.commands).toHaveLength(3);
      expect(work.commands[0]).toMatchObject({
        id: 'cmd-ok',
        title: 'Run unit tests',
        command: 'npm test',
        failed: false,
      });
      expect(work.commands[1]).toMatchObject({
        id: 'cmd-fail',
        title: 'npm run build',
        command: 'npm run build',
        failed: true,
      });
      expect(work.commands[2]).toMatchObject({
        id: 'cmd-sandbox-spoof',
        failed: false,
      });
    });

    it('treats quiet exit code 1 with no output as calm, but keeps timed-out or signalled no-output exits failed', () => {
      const quiet =
        '[starting directory: "workspace/"]\nCommand completed with no output.\n[exit code: 1]';
      const timedOut =
        '[starting directory: "workspace/"]\nCommand completed with no output.\n[exit code: 1][timed out after 5s]';
      const oom =
        '[starting directory: "workspace/"]\nCommand completed with no output.\n[exit code: 1][killed: out of memory]';

      expect(isQuietExit(quiet)).toBe(true);
      expect(isQuietExit(timedOut)).toBe(false);
      expect(isQuietExit(oom)).toBe(false);
      expect(isQuietExit('stdout:\nmatch\n[exit code: 1]')).toBe(false);

      const parts = [
        toolPart({
          id: 'q1',
          name: 'bash_tool',
          executor: 'attached_workspace',
          args: JSON.stringify({ command: 'rg missing' }),
          output: quiet,
        }),
        toolPart({
          id: 'q2',
          name: 'bash_tool',
          executor: 'attached_workspace',
          args: JSON.stringify({ command: 'rg slow' }),
          output: timedOut,
        }),
        toolPart({
          id: 'q3',
          name: 'bash_tool',
          executor: 'attached_workspace',
          args: JSON.stringify({ command: 'false' }),
          output: quiet,
        }),
      ];
      const work = readWork([reply('m1', parts)]);
      expect(work.commands[0]).toMatchObject({ id: 'q1', failed: false });
      expect(work.commands[1]).toMatchObject({ id: 'q2', failed: true });
      expect(work.commands[2]).toMatchObject({ id: 'q3', failed: true });
      expect(recoveredCalls(parts).has('q1')).toBe(true);
      expect(recoveredCalls(parts).has('q2')).toBe(false);
    });

    it('marks failed edits retried only when a later edit to the exact same file succeeds', () => {
      const m1 = reply('m1', [
        toolPart({
          id: 'e1',
          name: 'edit_file',
          args: JSON.stringify({ path: 'src/a.ts', old_text: 'wrong', new_text: 'right' }),
          output: 'Error: tool call failed: old_text not found',
        }),
        toolPart({
          id: 'e2',
          name: 'edit_file',
          args: JSON.stringify({ path: 'src/b.ts', old_text: 'wrong', new_text: 'right' }),
          output: 'Error: tool call failed: old_text not found',
        }),
      ]);
      const m2 = reply('m2', [
        toolPart({
          id: 'e3',
          name: 'edit_file',
          args: JSON.stringify({ path: 'src/a.ts', old_text: 'actual', new_text: 'right' }),
          output: 'Edited src/a.ts (exact match).',
        }),
      ]);

      const work = readWork([m1, m2]);
      expect(work.edited).toBe(1);
      const fileA = work.files.find((f) => f.path === 'src/a.ts')!;
      expect(fileA.changes.map((c) => [c.id, c.state, c.retried])).toEqual([
        ['e1', 'failed', true],
        ['e3', 'applied', false],
      ]);
      const fileB = work.files.find((f) => f.path === 'src/b.ts')!;
      expect(fileB.changes[0]).toMatchObject({ id: 'e2', state: 'failed', retried: false });
    });

    it('recovers failed commands only on exact command match, never on a different command', () => {
      const parts = [
        toolPart({
          id: 'cmd-1',
          name: 'bash_tool',
          executor: 'attached_workspace',
          args: JSON.stringify({ command: 'npm test' }),
          output: '[starting directory: "workspace/"]\nstderr:\nFAIL\n[exit code: 1]',
        }),
        toolPart({
          id: 'cmd-2',
          name: 'bash_tool',
          executor: 'attached_workspace',
          args: JSON.stringify({ command: 'npm test -- --watch=false' }),
          output: '[starting directory: "workspace/"]\nstdout:\nPASS\n[exit code: 0]',
        }),
      ];
      expect(recoveredCalls(parts).has('cmd-1')).toBe(false);

      const retried = [
        ...parts,
        toolPart({
          id: 'cmd-3',
          name: 'bash_tool',
          executor: 'attached_workspace',
          args: JSON.stringify({ command: 'npm test' }),
          output: '[starting directory: "workspace/"]\nstdout:\nPASS\n[exit code: 0]',
        }),
      ];
      expect(recoveredCalls(retried).has('cmd-1')).toBe(true);
      const later = reply('m2', [
        toolPart({
          id: 'cmd-1',
          name: 'bash_tool',
          args: { command: 'false' },
          output: 'Error processing tool: failed',
        }),
      ]);
      const commands = readWork([reply('m1', retried), later]).commands;
      expect(commands[0].recovered).toBe(true);
      expect(commands.at(-1)?.recovered).toBe(false);
    });

    it('recovers a failed call only when it is tried again in the same place', () => {
      const run = (id: string, args: Record<string, string>, output: string) =>
        toolPart({ id, name: 'bash_tool', args, output, executor: 'attached_workspace' });
      const failed = '[starting directory: "workspace/"]\nstderr:\nFAIL\n[exit code: 1]';
      const passed = '[starting directory: "workspace/"]\nstdout:\nPASS\n[exit code: 0]';
      const command = 'npm test';
      const recovered = recoveredCalls([
        run('api', { command, cwd: 'packages/api' }, failed),
        run('other', { command, workspace: 'two' }, failed),
        run('client-ok', { command, cwd: 'client' }, passed),
        run('api-ok', { command, cwd: 'packages/api' }, passed),
      ]);
      expect([...recovered]).toEqual(['api']);
    });

    it('takes a completed call without output as finished', () => {
      const work = readWork([
        reply('a-1', [
          toolPart({
            id: 'helper',
            name: Constants.SUBAGENT,
            args: { intent: 'Inspect docs' },
            runStepStatus: 'completed',
          }),
          toolPart({
            id: 'edit',
            name: 'edit_file',
            args: { path: 'a.ts', old_text: 'a', new_text: 'b' },
            runStepStatus: 'completed',
          }),
        ]),
      ]);
      expect(work.current).toBeUndefined();
      expect(work.files[0].changes[0].state).toBe('applied');
    });

    it('keeps a failed command without output until it is tried again', () => {
      const run = (id: string, runStepStatus: PartMetadata['runStepStatus']) =>
        toolPart({ id, name: 'bash_tool', args: { command: 'npm test' }, runStepStatus });
      const failed = run('one', 'failed');
      expect(readWork([reply('a-1', [failed])]).commands).toMatchObject([
        { failed: true, recovered: false },
      ]);
      expect(readWork([reply('a-1', [failed, run('two', 'completed')])]).commands).toMatchObject([
        { failed: true, recovered: true },
        { failed: false },
      ]);
    });

    it('names the call that still runs when a later one finished first', () => {
      const look = (id: string, intent: string, output: string) =>
        toolPart({ id, name: 'read_file', args: { intent }, output });
      const work = readWork([
        reply('a-1', [look('one', 'Inspect docs', ''), look('two', 'Read tests', 'done')]),
      ]);
      expect(work.current).toBe('Inspect docs');
    });

    it('keeps the same path in two workspaces apart', () => {
      const edit = (id: string, workspace?: string) =>
        toolPart({
          id,
          name: 'edit_file',
          args: { path: 'workspace/a.ts', old_text: 'a', new_text: 'b', workspace },
          output: 'Edited workspace/a.ts',
        });
      const work = readWork([reply('a-1', [edit('one'), edit('two', 'billing')])]);
      expect(work.edited).toBe(2);
      expect(work.files.map(({ path }) => path)).toEqual([
        'workspace/a.ts',
        'billing: workspace/a.ts',
      ]);
    });

    it('ignores declined (reject/respond), cancelled, and suggested-skill calls, and unwraps dispatched calls', () => {
      const msg = reply('m1', [
        toolPart({
          id: 'rejected-edit',
          name: 'edit_file',
          args: JSON.stringify({ path: 'src/secret.ts', old_text: 'a', new_text: 'b' }),
          output: 'Blocked: user rejected tool call',
          runStepStatus: 'completed',
          approval: { decision: 'reject' },
        }),
        toolPart({
          id: 'responded-cmd',
          name: 'bash_tool',
          args: JSON.stringify({ command: 'rm -rf tmp' }),
          output: 'Please do not delete tmp',
          runStepStatus: 'completed',
          approval: { decision: 'respond' },
        }),
        toolPart({
          id: 'cancelled-edit',
          name: 'edit_file',
          args: JSON.stringify({ path: 'src/cancel.ts', old_text: 'a', new_text: 'b' }),
          output: '',
          runStepStatus: 'cancelled',
        }),
        toolPart({
          id: 'suggested-skill',
          name: 'create_file',
          args: JSON.stringify({ path: 'skills/demo/SKILL.md', content: '# Demo\n' }),
          output: 'Suggested skills/demo/SKILL.md',
          skillLearning: { verdict: 'suggested' } as FullToolCall['skillLearning'],
        }),
        toolPart({
          id: 'timeout-edit',
          name: 'edit_file',
          args: JSON.stringify({ path: 'src/timeout.ts', old_text: 'a', new_text: 'b' }),
          output: 'Timed out',
          runStepStatus: 'completed',
          cause: 'timeout',
        }),
        toolPart({
          id: 'dispatched-edit',
          name: TOOL_DISPATCHER_NAME,
          args: JSON.stringify({
            name: 'edit_file',
            arguments: { path: 'src/dispatched.ts', old_text: 'old', new_text: 'new' },
          }),
          output: 'Edited src/dispatched.ts (exact match).',
        }),
      ]);

      const work = readWork([msg]);
      expect(work.commands).toEqual([]);
      expect(work.current).toBeUndefined();
      expect(work.files.map((f) => f.path)).toEqual(['src/timeout.ts', 'src/dispatched.ts']);
      expect(work.files[0].changes[0].state).toBe('failed');
      expect(work.files[1].changes[0].state).toBe('applied');
      expect(work.edited).toBe(1);
    });

    it('tracks helpers and live vs answered ask_user_question parts without stale cache', () => {
      const actionId = 'ask-action-work-test';
      const askPart = {
        type: 'ask_user_question',
        ask_user_question: {
          actionId,
          question: { question: 'Proceed?' },
        },
      } as unknown as StoredContentPart;
      const msg = reply('m1', [
        toolPart({
          id: 'sub-1',
          name: Constants.SUBAGENT,
          args: JSON.stringify({ prompt: 'Inspect docs' }),
          output: 'Done',
        }),
        askPart,
      ]);

      const before = readWork([msg]);
      expect(before.helpers).toBe(true);
      expect(before.asked).toBe(true);

      markAskUserQuestionAnswered(actionId);
      const after = readWork([msg]);
      expect(after.helpers).toBe(true);
      expect(after.asked).toBe(false);
    });
  });

  describe('branchReplies', () => {
    it('walks only assistant replies along the visible branch oldest-first and terminates on cycles', () => {
      const u1 = userMsg('u1', Constants.NO_PARENT);
      const a1 = reply('a1', [], 'u1');
      const u2 = userMsg('u2', 'a1');
      const a2Sibling = reply('a2-old', [], 'u2');
      const a2Current = reply('a2-new', [], 'u2');

      expect(
        branchReplies([u1, a1, u2, a2Sibling, a2Current], 'a2-new').map((m) => m.messageId),
      ).toEqual(['a1', 'a2-new']);
      expect(branchReplies([u1, a1], 'missing')).toEqual([]);

      const c1 = reply('c1', [], 'c2');
      const c2 = reply('c2', [], 'c1');
      expect(branchReplies([c1, c2], 'c2').map((m) => m.messageId)).toEqual(['c1', 'c2']);
    });
  });

  describe('streaming updates and long conversations', () => {
    it('reflects streamed tail updates cleanly while reusing cached history scans', () => {
      const history: TMessage[] = [];
      let parent: string = Constants.NO_PARENT;
      for (let i = 0; i < 200; i++) {
        const u = userMsg(`u-${i}`, parent);
        const parts: StoredContentPart[] = [
          { type: ContentTypes.TEXT, text: `Turn ${i}` } as StoredContentPart,
        ];
        if (i % 4 === 0) {
          const mod = (i / 4) % 10;
          parts.push(
            toolPart({
              id: `e-${i}`,
              name: 'edit_file',
              args: JSON.stringify({
                path: `src/mod-${mod}.ts`,
                old_text: `const v = ${i};`,
                new_text: `const v = ${i + 1};`,
              }),
              output: `Edited src/mod-${mod}.ts (exact match).`,
            }),
          );
        }
        if (i % 5 === 0) {
          parts.push(
            toolPart({
              id: `cmd-${i}`,
              name: 'bash_tool',
              executor: 'attached_workspace',
              args: JSON.stringify({ command: `npm test -- file-${i}` }),
              output: '[starting directory: "workspace/"]\nstdout:\nPASS\n[exit code: 0]',
            }),
          );
        }
        const a = reply(`a-${i}`, parts, u.messageId);
        history.push(u, a);
        parent = a.messageId;
      }

      const streamingTail = reply(
        'a-tail',
        [
          toolPart({
            id: 'tail-edit',
            name: 'edit_file',
            args: '{"intent":"Add banner","path":"src/tail.ts","old_text":"a","new_text":"b"}',
            output: '',
          }),
        ],
        parent,
      );
      const before = readWork(branchReplies([...history, streamingTail], 'a-tail'));
      expect(before.edited).toBe(10);
      expect(before.commands).toHaveLength(40);
      expect(before.current).toBe('Add banner');

      const finishedTail = reply(
        'a-tail',
        [
          toolPart({
            id: 'tail-edit',
            name: 'edit_file',
            args: '{"intent":"Add banner","path":"src/tail.ts","old_text":"a","new_text":"b"}',
            output: 'Edited src/tail.ts (exact match).',
          }),
        ],
        parent,
      );
      const after = readWork(branchReplies([...history, finishedTail], 'a-tail'));
      expect(after.edited).toBe(11);
      expect(after.current).toBeUndefined();
    });

    it('splits filename and folder for Windows backslash paths', () => {
      const work = readWork([
        reply('a-win', [
          toolPart({
            id: 'win-edit',
            name: 'edit_file',
            args: JSON.stringify({
              path: 'src\\app\\index.ts',
              old_text: 'a',
              new_text: 'b',
            }),
            output: 'Edited src\\app\\index.ts (exact match).',
          }),
        ]),
      ]);
      expect(work.files).toHaveLength(1);
      expect(work.files[0].name).toBe('index.ts');
      expect(work.files[0].folder).toBe('src\\app');
    });

    it('never marks an earlier failure recovered on a backgrounded command handle or suggested-only file write', () => {
      const backgroundHandle = JSON.stringify({
        background_task_id: 'bg-1',
        tool: 'bash_tool',
        status: 'running',
        message: 'Running in background; call check_background_task to inspect.',
      });
      const parts = [
        toolPart({
          id: 'cmd-fail',
          name: 'bash_tool',
          executor: 'attached_workspace',
          args: JSON.stringify({ command: 'npm test' }),
          output: '[starting directory: "workspace/"]\nstderr:\nFAIL\n[exit code: 1]',
          runStepStatus: 'failed',
        }),
        toolPart({
          id: 'cmd-bg',
          name: 'bash_tool',
          executor: 'attached_workspace',
          args: JSON.stringify({ command: 'npm test' }),
          output: backgroundHandle,
          runStepStatus: 'completed',
        }),
        toolPart({
          id: 'file-fail',
          name: 'create_file',
          args: JSON.stringify({ path: 'skills/demo/SKILL.md', content: '# Demo\n' }),
          output: 'Error: tool call failed: permission denied',
          runStepStatus: 'failed',
        }),
        toolPart({
          id: 'file-suggested',
          name: 'create_file',
          args: JSON.stringify({ path: 'skills/demo/SKILL.md', content: '# Demo\n' }),
          output: 'Suggested skills/demo/SKILL.md',
          runStepStatus: 'completed',
          skillLearning: { verdict: 'suggested' } as FullToolCall['skillLearning'],
        }),
      ];

      const recovered = recoveredCalls(parts);
      expect(recovered.has('cmd-fail')).toBe(false);
      expect(recovered.has('file-fail')).toBe(false);
      const work = readWork([reply('m-open', parts)]);
      expect(work.commands[0]).toMatchObject({ id: 'cmd-fail', failed: true, recovered: false });
      expect(work.files[0].changes[0]).toMatchObject({
        id: 'file-fail',
        state: 'failed',
        retried: false,
      });
    });

    it('reuses the work snapshot across streamed text deltas while updating when tool parts change', () => {
      const editPart = toolPart({
        id: 'e-1',
        name: 'edit_file',
        args: JSON.stringify({ path: 'src/app.ts', old_text: 'a', new_text: 'b' }),
        output: 'Edited src/app.ts (exact match).',
        runStepStatus: 'completed',
      });
      const first = readWork([
        reply('m-stream', [
          editPart,
          { type: ContentTypes.TEXT, text: 'First' } as StoredContentPart,
        ]),
      ]);
      const second = readWork([
        reply('m-stream', [
          editPart,
          { type: ContentTypes.TEXT, text: 'First word and more words' } as StoredContentPart,
        ]),
      ]);
      expect(second).toBe(first);

      const third = readWork([
        reply('m-stream', [
          editPart,
          toolPart({
            id: 'c-2',
            name: 'bash_tool',
            executor: 'attached_workspace',
            args: JSON.stringify({ command: 'npm test' }),
            output: '[starting directory: "workspace/"]\nstdout:\nPASS\n[exit code: 0]',
            runStepStatus: 'completed',
          }),
          { type: ContentTypes.TEXT, text: 'First word and more words' } as StoredContentPart,
        ]),
      ]);
      expect(third).not.toBe(first);
      expect(third.commands).toHaveLength(1);
    });
  });
});
