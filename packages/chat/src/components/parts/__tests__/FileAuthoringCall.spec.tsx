/**
 * @jest-environment jsdom
 */
import React from 'react';
import { render, screen } from '@testing-library/react';
import { initEnglish } from '../../../__fixtures__/i18n';
import FileAuthoringCall from '../FileAuthoringCall';

beforeAll(initEnglish);

jest.mock('../ProgressText', () => ({
  __esModule: true,
  default: ({
    phase,
    inProgressText,
    finishedText,
    icon,
  }: {
    phase: 'running' | 'completed' | 'cancelled' | 'failed';
    inProgressText: string;
    finishedText: string;
    icon: React.ReactNode;
  }) => (
    <div data-testid="progress-text">
      {icon}
      {phase === 'running' ? inProgressText : finishedText}
    </div>
  ),
}));

jest.mock('../CodeWindowHeader', () => ({
  __esModule: true,
  default: ({ language, label }: { language: string; label?: string }) => (
    <div data-testid="code-window-header" data-language={language} data-label={label} />
  ),
}));

jest.mock('../Attachment', () => ({
  __esModule: true,
  ...jest.requireActual('../Attachment'),
  AttachmentGroup: () => <div data-testid="attachment-group" />,
}));

jest.mock('../useLazyHighlight', () => {
  const { useState, useEffect } = jest.requireActual<typeof import('react')>('react');
  /** Mirrors the real hook's two-phase contract: the render that changed
   *  `code` still shows the previous highlight (or null), and the new
   *  nodes commit in a later passive effect. */
  const useMockLazyHighlight = (code?: string) => {
    const [highlighted, setHighlighted] = useState<string[] | null>(null);
    useEffect(() => {
      setHighlighted(code == null ? null : [code]);
    }, [code]);
    return highlighted;
  };
  return { __esModule: true, default: useMockLazyHighlight };
});

jest.mock('../useToolCallState', () => ({
  __esModule: true,
  /** Mirrors the real hook: options object in, a single `phase` out. */
  default: ({ initialProgress }: { initialProgress: number }) => ({
    showCode: true,
    toggleCode: jest.fn(),
    expandStyle: {},
    expandRef: { current: null },
    progress: initialProgress,
    phase: initialProgress < 1 ? 'running' : 'completed',
  }),
}));

describe('FileAuthoringCall', () => {
  it('shows create_file content args while the call is in progress', () => {
    render(
      <FileAuthoringCall
        toolName="create_file"
        initialProgress={0.5}
        isSubmitting={true}
        args={{
          file_path: 'skills/demo/SKILL.md',
          content: '# Demo\n\nUse this skill for testing.',
        }}
        output=""
      />,
    );

    expect(screen.getByTestId('progress-text')).toHaveTextContent('Creating SKILL.md');
    expect(screen.getByTestId('code-window-header')).toHaveAttribute('data-language', 'SKILL.md');
    expect(screen.getByText(/Use this skill for testing/)).toBeInTheDocument();
  });

  it('keeps authored content visible alongside the output after create_file completes', () => {
    render(
      <FileAuthoringCall
        toolName="create_file"
        initialProgress={1}
        isSubmitting={false}
        args={{
          file_path: 'skills/demo/SKILL.md',
          content: '# Demo\n\nLarge generated body stays visible after completion.',
        }}
        output="Created skills/demo/SKILL.md (4096 chars)."
      />,
    );

    expect(screen.getByTestId('progress-text')).toHaveTextContent('Created SKILL.md');
    expect(screen.getByTestId('code-window-header')).toHaveAttribute('data-language', 'SKILL.md');
    expect(screen.getByTestId('code-window-header')).toHaveAttribute(
      'data-label',
      'skills/demo/SKILL.md',
    );
    expect(screen.getByText(/Large generated body stays visible/)).toBeInTheDocument();
    /** The row already says it was created; the summary is not repeated. */
    expect(
      screen.queryByText('Created skills/demo/SKILL.md (4096 chars).'),
    ).not.toBeInTheDocument();
  });

  it('labels a create_file overwrite as Updated when the output summary says so', () => {
    render(
      <FileAuthoringCall
        toolName="create_file"
        initialProgress={1}
        isSubmitting={false}
        args={{
          file_path: 'skills/demo/SKILL.md',
          content: '# Demo\n\nRevised body.',
        }}
        output="Updated skills/demo/SKILL.md (8302 chars)."
      />,
    );

    expect(screen.getByTestId('progress-text')).toHaveTextContent('Updated SKILL.md');
    expect(document.querySelector('.lucide-file-pen-line')).not.toBeNull();
  });

  it.each([
    { toolName: 'edit_file', intent: undefined },
    { toolName: 'create_file', intent: undefined },
    { toolName: 'edit_file', intent: 'Adding the missing step' },
  ] as const)(
    'says a $toolName change to a skill was suggested while it waits for review (label: $intent)',
    ({ toolName, intent }) => {
      render(
        <FileAuthoringCall
          toolName={toolName}
          initialProgress={1}
          isSubmitting={false}
          args={{
            ...(intent != null && { intent }),
            path: 'skills/notes/SKILL.md',
            old_text: 'One.',
            new_text: 'Two.',
          }}
          output='Saved as a suggestion for the author of skill "notes" to review; the skill is unchanged.'
          skillLearning={{
            skillId: 'skill1',
            fromVersion: 1,
            mode: 'automatic',
            verdict: 'suggested',
            held: 'tainted',
          }}
        />,
      );

      expect(screen.getByTestId('progress-text')).toHaveTextContent(
        'Suggested a change to SKILL.md',
      );
    },
  );

  it('prefers the output diff over the args preview after edit_file completes', () => {
    const output = [
      'Edited skills/demo/SKILL.md (exact match).',
      '',
      '--- skills/demo/SKILL.md',
      '+++ skills/demo/SKILL.md',
      '@@ -1,1 +1,1 @@',
      '-old line',
      '+new line',
    ].join('\n');
    render(
      <FileAuthoringCall
        toolName="edit_file"
        initialProgress={1}
        isSubmitting={false}
        args={{
          file_path: 'skills/demo/SKILL.md',
          old_text: 'old line',
          new_text: 'new line',
        }}
        output={output}
      />,
    );

    expect(screen.getByText('old line')).toBeInTheDocument();
    expect(screen.getByText('new line')).toBeInTheDocument();
    expect(screen.queryByText(/--- old_text/)).not.toBeInTheDocument();
  });

  it('shows the attempted input alongside the error output when edit_file fails', () => {
    render(
      <FileAuthoringCall
        toolName="edit_file"
        initialProgress={1}
        isSubmitting={false}
        args={{
          file_path: 'skills/demo/SKILL.md',
          old_text: 'missing text',
          new_text: 'replacement',
        }}
        output="Error: old_text matched 0 locations in skills/demo/SKILL.md."
      />,
    );

    expect(screen.getByText('missing text')).toBeInTheDocument();
    expect(screen.getByText('replacement')).toBeInTheDocument();
    expect(screen.getByText(/matched 0 locations/)).toBeInTheDocument();
  });

  it('shows edit_file replacement args while the call is in progress', () => {
    render(
      <FileAuthoringCall
        toolName="edit_file"
        initialProgress={0.5}
        isSubmitting={true}
        args={{
          file_path: 'skills/demo/SKILL.md',
          old_text: 'description: Old behavior',
          new_text: 'description: New behavior',
        }}
        output=""
      />,
    );

    expect(screen.getByTestId('progress-text')).toHaveTextContent('Editing SKILL.md');
    expect(screen.getByTestId('code-window-header')).toHaveAttribute('data-language', 'SKILL.md');
    expect(screen.queryByText(/--- old_text/)).not.toBeInTheDocument();
    expect(screen.getByText('description: Old behavior')).toBeInTheDocument();
    expect(screen.getByText('description: New behavior')).toBeInTheDocument();
  });

  it('streams create_file content from partial JSON string args during run_step_delta', () => {
    render(
      <FileAuthoringCall
        toolName="create_file"
        initialProgress={0.5}
        isSubmitting={true}
        args={'{"file_path":"skills/demo/SKILL.md","content":"# Demo\\n\\nStreaming body so far'}
        output=""
      />,
    );

    expect(screen.getByTestId('progress-text')).toHaveTextContent('Creating SKILL.md');
    expect(screen.getByTestId('code-window-header')).toHaveAttribute('data-language', 'SKILL.md');
    expect(screen.getByText(/Streaming body so far/)).toBeInTheDocument();
  });

  it('streams edit_file replacement preview from partial JSON string args', () => {
    render(
      <FileAuthoringCall
        toolName="edit_file"
        initialProgress={0.5}
        isSubmitting={true}
        args={
          '{"file_path":"skills/demo/SKILL.md","old_text":"description: Old behavior","new_text":"description: New beh'
        }
        output=""
      />,
    );

    expect(screen.getByText('description: Old behavior')).toBeInTheDocument();
    expect(screen.getByText('description: New beh')).toBeInTheDocument();
  });

  it('streams batched edit_file previews from a partial edits array', () => {
    const args =
      '{"file_path":"skills/demo/SKILL.md","edits":[' +
      '{"old_text":"first old","new_text":"first new"},' +
      '{"old_text":"second old","new_text":"second n';
    render(
      <FileAuthoringCall
        toolName="edit_file"
        initialProgress={0.5}
        isSubmitting={true}
        args={args}
        output=""
      />,
    );

    const diff = screen.getByTestId('diff-view');
    expect(screen.getByText('first old')).toBeInTheDocument();
    expect(screen.getByText('first new')).toBeInTheDocument();
    expect(screen.getByText('second old')).toBeInTheDocument();
    expect(screen.getByText('second n')).toBeInTheDocument();
    expect(diff).toBeInTheDocument();
  });

  it('shows batched edit_file replacements from edits args while the call is in progress', () => {
    render(
      <FileAuthoringCall
        toolName="edit_file"
        initialProgress={0.5}
        isSubmitting={true}
        args={{
          file_path: 'skills/demo/SKILL.md',
          edits: [
            { old_text: 'first old', new_text: 'first new' },
            { old_text: 'second old', new_text: 'second new' },
          ],
        }}
        output=""
      />,
    );

    expect(screen.getByText('first old')).toBeInTheDocument();
    expect(screen.getByText('second new')).toBeInTheDocument();
  });
  it('renders replacements from a JSON-stringified edits batch after workspace update', () => {
    render(
      <FileAuthoringCall
        toolName="edit_file"
        initialProgress={1}
        isSubmitting={false}
        args={{
          file_path: 'workspace/demo/SKILL.md',
          edits: JSON.stringify([
            { old_text: 'description: Old behavior', new_text: 'description: New behavior' },
            { old_text: 'status: draft', new_text: 'status: published' },
          ]),
        }}
        output="Updated workspace/demo/SKILL.md with 2 exact replacements."
      />,
    );

    expect(screen.getByText('description: Old behavior')).toBeInTheDocument();
    expect(screen.getByText('description: New behavior')).toBeInTheDocument();
    expect(screen.getByText('status: draft')).toBeInTheDocument();
    expect(screen.getByText('status: published')).toBeInTheDocument();
    expect(
      screen.queryByText('Updated workspace/demo/SKILL.md with 2 exact replacements.'),
    ).not.toBeInTheDocument();
  });

  it('hides a bare success summary but keeps any other output', () => {
    const args = { file_path: 'src/a.ts', old_text: 'const a = 1;', new_text: 'const a = 2;' };
    const { rerender } = render(
      <FileAuthoringCall
        toolName="edit_file"
        initialProgress={1}
        isSubmitting={false}
        args={args}
        output="Edited"
      />,
    );
    expect(screen.queryByText('Edited')).not.toBeInTheDocument();

    rerender(
      <FileAuthoringCall
        toolName="edit_file"
        initialProgress={1}
        isSubmitting={false}
        args={args}
        output="Editor lock held by another process"
      />,
    );
    expect(screen.getByText('Editor lock held by another process')).toBeInTheDocument();
  });

  describe('success summary visibility', () => {
    const argsByTool = {
      create_file: { file_path: 'src/a.ts', content: 'export const a = 1;' },
      edit_file: { file_path: 'src/a.ts', old_text: 'const a = 1;', new_text: 'const a = 2;' },
    };
    const renderFinished = (toolName: 'create_file' | 'edit_file', output: string) =>
      render(
        <FileAuthoringCall
          toolName={toolName}
          initialProgress={1}
          isSubmitting={false}
          args={argsByTool[toolName]}
          output={output}
        />,
      );

    it.each([
      {
        name: 'a warning line',
        toolName: 'create_file',
        output: 'Created src/a.ts.\nWarning: bundled files could not be written.',
        shown: /bundled files could not be written/,
      },
      {
        name: 'a skill authoring warning list',
        toolName: 'create_file',
        output:
          'Created skills/demo/SKILL.md (4096 chars).\n\nWarnings:\n- frontmatter.owner [UNKNOWN_KEY]: "owner" is not a recognized frontmatter key and is stored as-is',
        shown: /not a recognized frontmatter key/,
      },
      {
        name: 'a syntax check result after an edit',
        toolName: 'edit_file',
        output:
          'Updated workspace/src/a.ts with 1 exact replacement.\n\n[syntax-check warning via tsc]\nsrc/a.ts(1,1): error TS1005',
        shown: /syntax-check warning via tsc/,
      },
    ] as const)('keeps the output when the summary is followed by $name', (row) => {
      renderFinished(row.toolName, row.output);

      expect(screen.getByText(row.shown)).toBeInTheDocument();
    });

    it.each([
      {
        name: 'the skill invocation hint',
        output:
          'Created skills/demo/SKILL.md (4096 chars). Invoke it with the skill tool when you want its instructions loaded.',
      },
      { name: 'a trailing newline', output: 'Created src/a.ts (19 chars).\n' },
    ])('hides a one-line summary with $name', ({ output }) => {
      renderFinished('create_file', output);

      expect(screen.getByText(/export const a = 1;/)).toBeInTheDocument();
      expect(screen.queryByText(output.trim())).not.toBeInTheDocument();
    });
  });

  it('renders replacements from JSON-stringified edits entries after workspace update', () => {
    render(
      <FileAuthoringCall
        toolName="edit_file"
        initialProgress={1}
        isSubmitting={false}
        args={{
          file_path: 'workspace/demo/SKILL.md',
          edits: [
            JSON.stringify({ old_text: 'enabled: false', new_text: 'enabled: true' }),
            JSON.stringify({ old_text: 'tier: free', new_text: 'tier: pro' }),
          ],
        }}
        output="Updated workspace/demo/SKILL.md with 2 exact replacements."
      />,
    );

    expect(screen.getByText('enabled: false')).toBeInTheDocument();
    expect(screen.getByText('enabled: true')).toBeInTheDocument();
    expect(screen.getByText('tier: free')).toBeInTheDocument();
    expect(screen.getByText('tier: pro')).toBeInTheDocument();
  });
});

/**
 * jsdom has no layout, so the capped pane's scroll geometry is stubbed:
 * `clientHeight` is fixed, `scrollHeight` either reads from mutable state
 * or derives from the pane's rendered text (so the async highlight commit
 * measurably changes it), and every `scrollTop` write the component makes
 * is recorded.
 */
const mockScrollMetrics = (
  el: HTMLElement,
  clientHeight: number,
  opts: { deriveHeightFromText?: boolean } = {},
) => {
  const state = { scrollHeight: 0, scrollTop: 0, writes: [] as number[] };
  Object.defineProperty(el, 'scrollHeight', {
    configurable: true,
    get: () =>
      opts.deriveHeightFromText === true ? (el.textContent?.length ?? 0) * 10 : state.scrollHeight,
  });
  Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => clientHeight });
  Object.defineProperty(el, 'scrollTop', {
    configurable: true,
    get: () => state.scrollTop,
    set: (value: number) => {
      state.scrollTop = value;
      state.writes.push(value);
    },
  });
  return state;
};

describe('FileAuthoringCall streaming follow-scroll', () => {
  const streamingCreate = (content: string) => (
    <FileAuthoringCall
      toolName="create_file"
      initialProgress={0.5}
      isSubmitting={true}
      args={`{"file_path":"skills/demo/SKILL.md","content":"${content}`}
      output=""
    />
  );

  it('pins the preview to the authored content as rendered, including the highlight commit', () => {
    const { container, rerender } = render(streamingCreate('# Demo\\nline one'));
    const pane = container.querySelector('.overflow-auto') as HTMLElement;
    const state = mockScrollMetrics(pane, 300, { deriveHeightFromText: true });

    rerender(streamingCreate('# Demo\\nline one\\nline two of the streamed body'));

    expect(pane.textContent).toContain('line two of the streamed body');
    expect(state.scrollTop).toBe((pane.textContent?.length ?? 0) * 10);
  });

  it('leaves a finished create_file preview alone', () => {
    const finishedCreate = (content: string) => (
      <FileAuthoringCall
        toolName="create_file"
        initialProgress={1}
        isSubmitting={false}
        args={{ file_path: 'skills/demo/SKILL.md', content }}
        output="Created skills/demo/SKILL.md (4096 chars)."
      />
    );
    const { container, rerender } = render(finishedCreate('# Demo\nline one'));
    const pane = container.querySelector('.overflow-auto') as HTMLElement;
    const state = mockScrollMetrics(pane, 300);
    state.scrollHeight = 1200;

    rerender(finishedCreate('# Demo\nline one\nline two'));

    expect(state.writes).toHaveLength(0);
  });
});
