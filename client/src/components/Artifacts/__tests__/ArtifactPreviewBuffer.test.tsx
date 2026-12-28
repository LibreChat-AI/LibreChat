import React from 'react';
import * as Tabs from '@radix-ui/react-tabs';
import { ThemeContext } from '@librechat/client';
import { act, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { SandpackPreviewRef } from '@codesandbox/sandpack-react/unstyled';
import type { Artifact } from '~/common';
import { EditorProvider } from '~/Providers/EditorContext';
import SandboxArtifactTabs from '../SandboxArtifactTabs';

let typeInEditor: ((value: string) => void) | undefined;
let settleSave: (() => void) | undefined;

jest.mock('@monaco-editor/react', () => ({
  __esModule: true,
  default: ({ onChange }: { onChange: (value: string) => void }) => {
    typeInEditor = onChange;
    return null;
  },
}));

/** Sandpack runs in a remote frame, so the preview is read from the files it is handed. */
jest.mock('@codesandbox/sandpack-react/unstyled', () => ({
  SandpackProvider: ({ files }: { files: Record<string, string | { code: string }> }) => {
    const file = files['content.md'];
    return <pre data-testid="preview">{typeof file === 'string' ? file : file?.code}</pre>;
  },
  SandpackPreview: () => null,
  useSandpack: () => ({ sandpack: {}, listen: () => () => {} }),
}));

jest.mock('~/Providers', () => ({
  useArtifactsContext: () => ({ isSubmitting: false }),
  useShareContext: () => ({}),
}));

jest.mock('~/data-provider', () => ({
  ...jest.requireActual('~/data-provider/Messages/mutations'),
  useGetStartupConfig: () => ({ data: {} }),
  useGetSharedStartupConfig: () => ({ data: undefined }),
}));

jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  dataService: {
    editArtifact: (vars: { index: number }) =>
      new Promise((resolve) => {
        settleSave = () =>
          resolve({
            ...vars,
            content: [],
            text: '',
            conversationId: 'convo',
            artifactRevisions: { [vars.index]: 1 },
          });
      }),
  },
}));

const artifact: Artifact = {
  id: 'artifact',
  lastUpdateTime: 0,
  index: 0,
  revision: 0,
  messageId: 'message',
  content: 'ORIGINAL',
  type: 'text/plain',
};

const previewRef = {
  current: undefined,
} as unknown as React.MutableRefObject<SandpackPreviewRef>;

const flush = () =>
  act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    jest.advanceTimersByTime(1);
    await Promise.resolve();
  });

const renderPane = () => {
  const client = new QueryClient();
  let tab = 'code';
  let current = artifact;
  const tree = () => (
    <QueryClientProvider client={client}>
      <ThemeContext.Provider
        value={
          { resolvedMode: 'dark', highContrast: false } as React.ContextType<typeof ThemeContext>
        }
      >
        <EditorProvider>
          <Tabs.Root value={tab}>
            <SandboxArtifactTabs artifact={current} previewRef={previewRef} />
          </Tabs.Root>
        </EditorProvider>
      </ThemeContext.Provider>
    </QueryClientProvider>
  );
  const view = render(tree());
  return {
    showPreview: () => {
      tab = 'preview';
      view.rerender(tree());
    },
    receive: (next: Partial<Artifact>) => {
      current = { ...current, ...next };
      view.rerender(tree());
    },
  };
};

const type = (value: string) => act(() => typeInEditor?.(value));

const save = async () => {
  act(() => {
    jest.advanceTimersByTime(500);
  });
  await flush();
  await act(async () => settleSave?.());
  await flush();
};

describe('artifact Preview after an edit in this tab', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    typeInEditor = undefined;
    settleSave = undefined;
  });

  afterEach(() => {
    jest.runOnlyPendingTimers();
    jest.useRealTimers();
  });

  it('follows a change made elsewhere once the edit is saved', async () => {
    const pane = renderPane();
    type('SAVED HERE');
    await save();
    pane.showPreview();

    /* The saved text stays on screen while this tab's copy of the message lags behind. */
    expect(screen.getByTestId('preview')).toHaveTextContent('SAVED HERE');
    pane.receive({ revision: 1, content: 'SAVED HERE' });
    pane.receive({ revision: 2, content: 'CHANGED ELSEWHERE' });

    expect(screen.getByTestId('preview')).toHaveTextContent('CHANGED ELSEWHERE');
  });

  it('keeps an edit that is not saved yet over a change made elsewhere', async () => {
    const pane = renderPane();
    type('SAVED HERE');
    await save();
    type('STILL TYPING');
    pane.showPreview();
    pane.receive({ revision: 2, content: 'CHANGED ELSEWHERE' });

    expect(screen.getByTestId('preview')).toHaveTextContent('STILL TYPING');
  });
});
