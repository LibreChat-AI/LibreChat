import React from 'react';
import { RecoilRoot, useRecoilValue } from 'recoil';
import { FilesHostProvider } from '@librechat/chat/react';
import { ContentTypes, Tools } from 'librechat-data-provider';
import { createStore, Provider as JotaiProvider } from 'jotai';
import { render as renderRtl, screen, fireEvent, act } from '@testing-library/react';
import type { TAttachment, TMessage, TMessageContentParts } from 'librechat-data-provider';
import type { RenderOptions } from '@testing-library/react';
import type { FilesHost } from '@librechat/chat/react';
import type { Artifact } from '~/common';
import { classifyAttachment, renderAttachmentArtifact } from '../attachmentHost';
import SearchContent from '~/components/Chat/Messages/Content/SearchContent';
import { newestToolArtifactsAtom } from '~/components/Artifacts/state';
import { AttachmentGroup } from '../Attachment';
import { MessageContext } from '~/Providers';
import '~/Providers/MessagePartsHostContext';
import '../renderers';
import store from '~/store';

const filesHost: FilesHost = {
  renderEndpointIcon: () => null,
  useDeleteFile: () => () => undefined,
  getPreviewUrl: () => undefined,
  useAttachmentDownload: () => () => undefined,
  useAttachmentPreview: () => ({ status: 'ready' }),
  useKnownFiles: () => [],
  classifyAttachment,
  renderAttachmentArtifact,
};

function renderWithHost(
  ui: React.ReactElement,
  options?: Omit<RenderOptions, 'wrapper'> & { jotaiStore?: ReturnType<typeof createStore> },
) {
  const { jotaiStore = createStore(), ...rtlOptions } = options ?? {};
  return renderRtl(ui, {
    ...rtlOptions,
    wrapper: ({ children }) => (
      <JotaiProvider store={jotaiStore}>
        <FilesHostProvider host={filesHost}>{children}</FilesHostProvider>
      </JotaiProvider>
    ),
  });
}

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useAttachmentPreviewSync: () => ({ status: 'ready', previewError: undefined, isPolling: false }),
}));

jest.mock('../LogLink', () => ({
  useAttachmentLink: () => ({ handleDownload: jest.fn() }),
}));

jest.mock('@librechat/chat/components', () => ({
  ...jest.requireActual('@librechat/chat/components'),
  useExpandCollapse: (isExpanded: boolean) => ({
    style: { display: 'grid', gridTemplateRows: isExpanded ? '1fr' : '0fr' },
    ref: { current: null },
  }),
  FileContainer: ({ file, displayName }: { file: { filename?: string }; displayName?: string }) => (
    <div data-testid="file-container">{displayName ?? file.filename ?? ''}</div>
  ),
  FilePreview: () => <div data-testid="file-preview" />,
}));

jest.mock('~/components/Chat/Messages/Content/Image', () => ({
  __esModule: true,
  default: ({ altText }: { altText?: string }) => <img alt={altText ?? ''} data-testid="image" />,
}));

jest.mock('~/components/Messages/Content/Mermaid/Mermaid', () => ({
  __esModule: true,
  default: ({
    children,
    artifact,
  }: {
    children: string;
    artifact?: { id: string; title?: string; type?: string; content?: string };
  }) => (
    <div
      data-testid="mermaid-render"
      data-artifact-id={artifact?.id}
      data-artifact-title={artifact?.title}
      data-artifact-type={artifact?.type}
      data-artifact-content={artifact?.content}
    >
      {children}
    </div>
  ),
}));

jest.mock('~/utils', () => ({
  cn: (...classes: Array<string | false | null | undefined>) => classes.filter(Boolean).join(' '),
  getFileType: () => ({ paths: [], color: '', title: 'Artifact' }),
  logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
  isArtifactRoute: () => false,
  mapAttachments: jest.requireActual('~/utils/map').mapAttachments,
  buildAttachmentsByName: () => new Map(),
  buildFilesByName: () => new Map(),
}));

/** Replace only ExecuteCode with its AttachmentGroup so SearchContent -> MessageContext -> ToolArtifactCard stays real. */
jest.mock('..', () => {
  const actual = jest.requireActual('..');
  return {
    __esModule: true,
    ...actual,
    ExecuteCode: ({ attachments }: { attachments?: TAttachment[] }) => (
      <actual.AttachmentGroup attachments={attachments} />
    ),
  };
});

const baseAttachment = (overrides: Partial<TAttachment> = {}): TAttachment =>
  ({
    file_id: 'file-1',
    filename: 'unset',
    filepath: '/files/file-1',
    type: 'application/octet-stream',
    ...overrides,
  }) as TAttachment;

const InMessage = ({ id, children }: { id: string; children: React.ReactNode }) => (
  <MessageContext.Provider value={{ messageId: id, isExpanded: false }}>
    {children}
  </MessageContext.Provider>
);

const ArtifactsProbe = ({
  onSnapshot,
}: {
  onSnapshot: (state: {
    artifacts: Record<string, Artifact | undefined>;
    currentId: string | null;
  }) => void;
}) => {
  const artifacts = useRecoilValue(store.artifactsState);
  const currentId = useRecoilValue(store.currentArtifactId);
  React.useEffect(() => {
    onSnapshot({ artifacts: artifacts ?? {}, currentId });
  });
  return null;
};

describe('ToolArtifactCard message-scoped dedup and newest-version selection', () => {
  it('shows a card on every message that holds the same file identity', () => {
    const html = () =>
      baseAttachment({ file_id: 'shared-file', filename: 'index.html', text: '<h1>hi</h1>' });
    const { container } = renderWithHost(
      <RecoilRoot>
        <InMessage id="m1">
          <AttachmentGroup attachments={[html()]} />
        </InMessage>
        <InMessage id="m2">
          <AttachmentGroup attachments={[html()]} />
        </InMessage>
      </RecoilRoot>,
    );
    expect(container.querySelectorAll('[data-artifact-trigger]')).toHaveLength(2);
    expect(screen.getAllByText('index.html')).toHaveLength(2);
  });

  it('collapses two cards for the same file within one message to one card', () => {
    const dup = baseAttachment({
      file_id: 'dup-in-message',
      filename: 'index.html',
      text: '<h1>v1</h1>',
    });
    const { container } = renderWithHost(
      <RecoilRoot>
        <InMessage id="m1">
          <AttachmentGroup attachments={[dup]} />
          <AttachmentGroup attachments={[dup]} />
        </InMessage>
      </RecoilRoot>,
    );
    expect(container.querySelectorAll('[data-artifact-trigger]')).toHaveLength(1);
  });

  it('keeps the panel on the newest version even when the older card mounts after the newer one', () => {
    const newer = baseAttachment({
      file_id: 'versioned',
      filename: 'report.html',
      text: '<h1>v2 (newer)</h1>',
      updatedAt: '2024-01-02T00:00:00.000Z',
    });
    const older = baseAttachment({
      file_id: 'versioned',
      filename: 'report.html',
      text: '<h1>v1 (older)</h1>',
      updatedAt: '2024-01-01T00:00:00.000Z',
    });
    let content: string | null = null;
    renderWithHost(
      <RecoilRoot>
        <ArtifactsProbe
          onSnapshot={({ artifacts }) => {
            content = artifacts['tool-artifact-versioned']?.content ?? null;
          }}
        />
        <InMessage id="m1">
          <AttachmentGroup attachments={[newer]} />
        </InMessage>
        <InMessage id="m2">
          <AttachmentGroup attachments={[older]} />
        </InMessage>
      </RecoilRoot>,
    );
    expect(content).toBe('<h1>v2 (newer)</h1>');
  });

  it('keeps the newer content after the newer card unmounts and the older card mounts fresh', () => {
    const newer = baseAttachment({
      file_id: 'remount',
      filename: 'notes.html',
      text: '<h1>v2 (newer)</h1>',
      updatedAt: '2024-01-02T00:00:00.000Z',
    });
    const older = baseAttachment({
      file_id: 'remount',
      filename: 'notes.html',
      text: '<h1>v1 (older)</h1>',
      updatedAt: '2024-01-01T00:00:00.000Z',
    });
    let content: string | null = null;
    const onSnapshot = ({ artifacts }: { artifacts: Record<string, Artifact | undefined> }) => {
      content = artifacts['tool-artifact-remount']?.content ?? null;
    };
    const { rerender } = renderWithHost(
      <RecoilRoot>
        <ArtifactsProbe onSnapshot={onSnapshot} />
        <InMessage id="m1">
          <AttachmentGroup attachments={[newer]} />
        </InMessage>
      </RecoilRoot>,
    );
    expect(content).toBe('<h1>v2 (newer)</h1>');

    rerender(
      <RecoilRoot>
        <ArtifactsProbe onSnapshot={onSnapshot} />
        <InMessage id="m2">
          <AttachmentGroup attachments={[older]} />
        </InMessage>
      </RecoilRoot>,
    );
    expect(content).toBe('<h1>v2 (newer)</h1>');
  });

  it('advances registered lastUpdateTime when a newer card has identical content', () => {
    const t100 = baseAttachment({
      file_id: 'same-content-ts',
      filename: 'report.html',
      text: '<h1>A</h1>',
      updatedAt: '2024-01-01T00:00:00.000Z',
    });
    const t300 = baseAttachment({
      file_id: 'same-content-ts',
      filename: 'report.html',
      text: '<h1>A</h1>',
      updatedAt: '2024-01-03T00:00:00.000Z',
    });
    const t200 = baseAttachment({
      file_id: 'same-content-ts',
      filename: 'report.html',
      text: '<h1>B</h1>',
      updatedAt: '2024-01-02T00:00:00.000Z',
    });
    let content: string | null = null;
    const onSnapshot = ({ artifacts }: { artifacts: Record<string, Artifact | undefined> }) => {
      content = artifacts['tool-artifact-same-content-ts']?.content ?? null;
    };
    const { rerender } = renderWithHost(
      <RecoilRoot>
        <ArtifactsProbe onSnapshot={onSnapshot} />
        <InMessage id="m1">
          <AttachmentGroup attachments={[t100]} />
        </InMessage>
      </RecoilRoot>,
    );
    expect(content).toBe('<h1>A</h1>');

    rerender(
      <RecoilRoot>
        <ArtifactsProbe onSnapshot={onSnapshot} />
        <InMessage id="m2">
          <AttachmentGroup attachments={[t300]} />
        </InMessage>
      </RecoilRoot>,
    );
    expect(content).toBe('<h1>A</h1>');

    rerender(
      <RecoilRoot>
        <ArtifactsProbe onSnapshot={onSnapshot} />
        <InMessage id="m3">
          <AttachmentGroup attachments={[t200]} />
        </InMessage>
      </RecoilRoot>,
    );
    expect(content).toBe('<h1>A</h1>');
  });
});

describe('ToolArtifactCard file identity for id-less attachments', () => {
  it('renders two card triggers for two id-less files sharing a filename but differing by filepath', () => {
    const first = baseAttachment({
      file_id: undefined,
      filename: 'index.html',
      filepath: '/uploads/session-a/index.html',
      text: '<h1>A</h1>',
    });
    const second = baseAttachment({
      file_id: undefined,
      filename: 'index.html',
      filepath: '/uploads/session-b/index.html',
      text: '<h1>B</h1>',
    });
    let state: { artifacts: Record<string, Artifact | undefined>; currentId: string | null } = {
      artifacts: {},
      currentId: null,
    };

    const { container } = renderWithHost(
      <RecoilRoot>
        <ArtifactsProbe onSnapshot={(next) => (state = next)} />
        <InMessage id="m1">
          <AttachmentGroup attachments={[first, second]} />
        </InMessage>
      </RecoilRoot>,
    );

    const triggers = container.querySelectorAll('[data-artifact-trigger]');
    expect(triggers).toHaveLength(2);

    const firstId = 'tool-artifact-/uploads/session-a/index.html';
    const secondId = 'tool-artifact-/uploads/session-b/index.html';
    const triggerIds = Array.from(triggers).map((el) => el.getAttribute('data-artifact-trigger'));
    expect([...triggerIds].sort()).toEqual([firstId, secondId].sort());
    expect(state.artifacts[firstId]?.content).toBe('<h1>A</h1>');
    expect(state.artifacts[secondId]?.content).toBe('<h1>B</h1>');

    fireEvent.click(container.querySelector(`[data-artifact-trigger="${firstId}"]`) as HTMLElement);
    expect(state.currentId).toBe(firstId);
    fireEvent.click(
      container.querySelector(`[data-artifact-trigger="${secondId}"]`) as HTMLElement,
    );
    expect(state.currentId).toBe(secondId);
  });
});

describe('ToolMermaidArtifact message-scoped dedup and newest-version selection', () => {
  const mermaidCards = () => screen.getAllByTestId('mermaid-render');
  const mmd = (fileId: string, text: string, updatedAt?: string) =>
    baseAttachment({ file_id: fileId, filename: 'flow.mmd', text, updatedAt });

  it('shows one diagram card per message and collapses duplicates within one message', () => {
    const diagram = mmd('diagram', 'graph TD\nA-->B');
    const { rerender } = renderWithHost(
      <RecoilRoot>
        <InMessage id="m1">
          <AttachmentGroup attachments={[diagram]} />
        </InMessage>
        <InMessage id="m2">
          <AttachmentGroup attachments={[diagram]} />
        </InMessage>
      </RecoilRoot>,
    );
    expect(mermaidCards()).toHaveLength(2);

    rerender(
      <RecoilRoot>
        <InMessage id="m1">
          <AttachmentGroup attachments={[diagram]} />
          <AttachmentGroup attachments={[diagram]} />
        </InMessage>
      </RecoilRoot>,
    );
    expect(mermaidCards()).toHaveLength(1);
  });

  it('offers the newest version regardless of mount order without writing artifactsState on mount', () => {
    const older = mmd('diagram-1', 'graph TD\nA-->B', '2024-01-01T00:00:00.000Z');
    const newer = mmd('diagram-1', 'graph TD\nA-->C', '2024-01-02T00:00:00.000Z');
    let artifactKeys: string[] = [];

    const { unmount } = renderWithHost(
      <RecoilRoot>
        <ArtifactsProbe onSnapshot={({ artifacts }) => (artifactKeys = Object.keys(artifacts))} />
        <InMessage id="m1">
          <AttachmentGroup attachments={[older]} />
        </InMessage>
        <InMessage id="m2">
          <AttachmentGroup attachments={[newer]} />
        </InMessage>
      </RecoilRoot>,
    );
    const cards = mermaidCards();
    expect(cards).toHaveLength(2);
    cards.forEach((card) =>
      expect(card).toHaveAttribute('data-artifact-content', 'graph TD\nA-->C'),
    );
    expect(cards[0].textContent).toBe('graph TD\nA-->B');
    expect(cards[1].textContent).toBe('graph TD\nA-->C');
    expect(artifactKeys).toHaveLength(0);
    unmount();

    renderWithHost(
      <RecoilRoot>
        <InMessage id="m1">
          <AttachmentGroup attachments={[newer]} />
        </InMessage>
        <InMessage id="m2">
          <AttachmentGroup attachments={[older]} />
        </InMessage>
      </RecoilRoot>,
    );
    const reversed = mermaidCards();
    reversed.forEach((card) =>
      expect(card).toHaveAttribute('data-artifact-content', 'graph TD\nA-->C'),
    );
    expect(reversed[0].textContent).toBe('graph TD\nA-->C');
    expect(reversed[1].textContent).toBe('graph TD\nA-->B');
  });

  it('keeps the newer content after the newer card unmounts and the older card mounts fresh', () => {
    const jotaiStore = createStore();
    const newer = mmd('diagram-1', 'graph TD\nA-->C', '2024-01-02T00:00:00.000Z');
    const older = mmd('diagram-1', 'graph TD\nA-->B', '2024-01-01T00:00:00.000Z');
    const { unmount } = renderWithHost(
      <RecoilRoot>
        <InMessage id="m1">
          <AttachmentGroup attachments={[newer]} />
        </InMessage>
      </RecoilRoot>,
      { jotaiStore },
    );
    expect(screen.getByTestId('mermaid-render')).toHaveAttribute(
      'data-artifact-content',
      'graph TD\nA-->C',
    );
    unmount();

    renderWithHost(
      <RecoilRoot>
        <InMessage id="m2">
          <AttachmentGroup attachments={[older]} />
        </InMessage>
      </RecoilRoot>,
      { jotaiStore },
    );
    const reopened = screen.getByTestId('mermaid-render');
    expect(reopened).toHaveAttribute('data-artifact-content', 'graph TD\nA-->C');
    expect(reopened.textContent).toBe('graph TD\nA-->B');
  });

  it('settles on one version when two diagrams for the same file share lastUpdateTime', () => {
    const jotaiStore = createStore();
    const renderPair = () =>
      renderWithHost(
        <RecoilRoot>
          <InMessage id="m1">
            <AttachmentGroup attachments={[mmd('diagram-tie', 'graph TD\nA-->B')]} />
          </InMessage>
          <InMessage id="m2">
            <AttachmentGroup attachments={[mmd('diagram-tie', 'graph TD\nA-->C')]} />
          </InMessage>
        </RecoilRoot>,
        { jotaiStore },
      );

    const { unmount } = renderPair();
    const settled = mermaidCards()[0].getAttribute('data-artifact-content');
    expect(['graph TD\nA-->B', 'graph TD\nA-->C']).toContain(settled);
    expect(mermaidCards()[1]).toHaveAttribute('data-artifact-content', settled as string);
    unmount();

    renderPair();
    mermaidCards().forEach((card) =>
      expect(card).toHaveAttribute('data-artifact-content', settled as string),
    );
  });

  it('repopulates newest diagram version after a conversation reset clears newestToolArtifactsAtom', () => {
    const jotaiStore = createStore();
    const older = mmd('diagram-reset', 'graph TD\nA-->B', '2024-01-01T00:00:00.000Z');
    const newer = mmd('diagram-reset', 'graph TD\nA-->C', '2024-01-02T00:00:00.000Z');
    renderWithHost(
      <RecoilRoot>
        <InMessage id="m1">
          <AttachmentGroup attachments={[older]} />
        </InMessage>
        <InMessage id="m2">
          <AttachmentGroup attachments={[newer]} />
        </InMessage>
      </RecoilRoot>,
      { jotaiStore },
    );
    mermaidCards().forEach((card) =>
      expect(card).toHaveAttribute('data-artifact-content', 'graph TD\nA-->C'),
    );

    act(() => {
      jotaiStore.set(newestToolArtifactsAtom, {});
    });

    mermaidCards().forEach((card) =>
      expect(card).toHaveAttribute('data-artifact-content', 'graph TD\nA-->C'),
    );
  });

  it('lets a mounted diagram update its own cached version on a tied timestamp', () => {
    const jotaiStore = createStore();
    const { rerender } = renderWithHost(
      <RecoilRoot>
        <InMessage id="m1">
          <AttachmentGroup attachments={[mmd('diagram-live', 'graph TD\nA-->B')]} />
        </InMessage>
      </RecoilRoot>,
      { jotaiStore },
    );
    expect(screen.getByTestId('mermaid-render')).toHaveAttribute(
      'data-artifact-content',
      'graph TD\nA-->B',
    );

    rerender(
      <RecoilRoot>
        <InMessage id="m1">
          <AttachmentGroup attachments={[mmd('diagram-live', 'graph TD\nA-->UPDATED')]} />
        </InMessage>
      </RecoilRoot>,
    );
    expect(screen.getByTestId('mermaid-render')).toHaveAttribute(
      'data-artifact-content',
      'graph TD\nA-->UPDATED',
    );
  });

  it('transfers tied ownership when a diagram remounts or a later message supplies updated content', () => {
    const jotaiStore = createStore();
    const { unmount } = renderWithHost(
      <RecoilRoot>
        <InMessage id="m1">
          <AttachmentGroup attachments={[mmd('diagram-remount-tie', 'graph TD\nA-->OLD')]} />
        </InMessage>
      </RecoilRoot>,
      { jotaiStore },
    );
    expect(screen.getByTestId('mermaid-render')).toHaveAttribute(
      'data-artifact-content',
      'graph TD\nA-->OLD',
    );
    unmount();

    renderWithHost(
      <RecoilRoot>
        <InMessage id="m2">
          <AttachmentGroup attachments={[mmd('diagram-remount-tie', 'graph TD\nA-->NEW')]} />
        </InMessage>
      </RecoilRoot>,
      { jotaiStore },
    );
    expect(screen.getByTestId('mermaid-render')).toHaveAttribute(
      'data-artifact-content',
      'graph TD\nA-->NEW',
    );
  });
});

describe('ToolArtifactCard tied writes settle once and do not ping-pong', () => {
  const tieId = 'tool-artifact-tie-file';
  const cardA = baseAttachment({ file_id: 'tie-file', filename: 'tie.html', text: '<h1>A</h1>' });
  const cardB = baseAttachment({ file_id: 'tie-file', filename: 'tie.html', text: '<h1>B</h1>' });

  const WriteHistoryProbe = ({ onWrite }: { onWrite: (content: string | null) => void }) => {
    const artifacts = useRecoilValue(store.artifactsState);
    const entry = artifacts?.[tieId];
    const lastSeen = React.useRef<typeof entry>(undefined);
    React.useEffect(() => {
      if (entry !== lastSeen.current) {
        lastSeen.current = entry;
        onWrite(entry?.content ?? null);
      }
    });
    return null;
  };

  it.each(['sequential', 'simultaneous'] as const)(
    'settles on one version without looping (%s mount)',
    (mode) => {
      const writes: (string | null)[] = [];
      const onWrite = (content: string | null) => writes.push(content);
      const both = (
        <RecoilRoot>
          <WriteHistoryProbe onWrite={onWrite} />
          <InMessage id="m1">
            <AttachmentGroup attachments={[cardA]} />
          </InMessage>
          <InMessage id="m2">
            <AttachmentGroup attachments={[cardB]} />
          </InMessage>
        </RecoilRoot>
      );

      const { rerender } = renderWithHost(
        mode === 'sequential' ? (
          <RecoilRoot>
            <WriteHistoryProbe onWrite={onWrite} />
            <InMessage id="m1">
              <AttachmentGroup attachments={[cardA]} />
            </InMessage>
          </RecoilRoot>
        ) : (
          both
        ),
      );
      if (mode === 'sequential') {
        rerender(both);
      }

      expect(writes.length).toBeLessThanOrEqual(2);
      const settled = writes[writes.length - 1];
      expect(['<h1>A</h1>', '<h1>B</h1>']).toContain(settled);

      rerender(both);
      expect(writes.length).toBeLessThanOrEqual(2);
      expect(writes[writes.length - 1]).toBe(settled);
    },
  );
});

describe('SearchContent places cards per message', () => {
  const searchMessage = (overrides: Partial<TMessage> = {}): TMessage =>
    ({ messageId: 'm', text: '', ...overrides }) as TMessage;

  const toolCallPart = (toolCallId: string): TMessageContentParts =>
    ({
      type: ContentTypes.TOOL_CALL,
      [ContentTypes.TOOL_CALL]: { id: toolCallId, name: Tools.execute_code, args: '{}' },
    }) as unknown as TMessageContentParts;

  it('shows a card under each search-result message and collapses duplicates within one message', () => {
    const file = (fileId: string, toolCallId: string) =>
      baseAttachment({
        file_id: fileId,
        filename: 'result.html',
        text: '<h1>result</h1>',
        toolCallId,
      } as Partial<TAttachment>);

    const { container, rerender } = renderWithHost(
      <RecoilRoot>
        <SearchContent
          message={searchMessage({ messageId: 'search-m1', content: [toolCallPart('call-1')] })}
          attachments={[file('search-shared-file', 'call-1')]}
        />
        <SearchContent
          message={searchMessage({ messageId: 'search-m2', content: [toolCallPart('call-2')] })}
          attachments={[file('search-shared-file', 'call-2')]}
        />
      </RecoilRoot>,
    );

    expect(container.querySelectorAll('[data-artifact-trigger]')).toHaveLength(2);
    expect(screen.getAllByText('result.html')).toHaveLength(2);

    const dup = file('search-dup-file', 'call-dup');
    rerender(
      <RecoilRoot>
        <SearchContent
          message={searchMessage({ messageId: 'search-m3', content: [toolCallPart('call-dup')] })}
          attachments={[dup, dup]}
        />
      </RecoilRoot>,
    );
    expect(container.querySelectorAll('[data-artifact-trigger]')).toHaveLength(1);
  });
});
