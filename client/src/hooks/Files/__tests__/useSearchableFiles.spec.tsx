import { RecoilRoot } from 'recoil';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Constants, QueryKeys, dataService } from 'librechat-data-provider';
import type {
  TFile,
  TMessage,
  TConversation,
  TStartupConfig,
  TEphemeralAgent,
} from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { ExtendedFile } from '~/common';
import useSearchableFiles from '../useSearchableFiles';
import { ephemeralAgentByConvoId } from '~/store';
import * as dataProvider from '~/data-provider';
import * as Providers from '~/Providers';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return { ...actual, dataService: { ...actual.dataService, getFileExclusion: jest.fn() } };
});
let permitted = true;
jest.mock('~/hooks/Roles/useHasAccess', () => ({
  __esModule: true,
  default: () => permitted,
}));
jest.mock('~/hooks/Roles/useProjectsAccess', () => ({
  __esModule: true,
  default: () => ({ canUse: true }),
}));

const conversationId = 'convo-1';
const message = (messageId: string, parentMessageId: string, file_id?: string) =>
  ({
    messageId,
    parentMessageId,
    conversationId,
    isCreatedByUser: true,
    files: file_id ? [{ file_id }] : undefined,
  }) as TMessage;
const messages = [
  message('first', Constants.NO_PARENT, 'indexed'),
  message('reply', 'first'),
  message('sibling', Constants.NO_PARENT, 'plain'),
];
const fileMap = {
  indexed: { file_id: 'indexed', embedded: true },
  cleared: { file_id: 'cleared', metadata: { searchDestination: true } },
  plain: { file_id: 'plain', embedded: false },
} as unknown as Record<string, TFile>;

interface Case {
  latest?: string;
  choice?: boolean;
  endpoint?: string;
  composer?: string;
  projectFiles?: string[];
  excluded?: string[];
  /** The left-out files are known already, as after the chat's file list was open. */
  listed?: boolean;
  rows?: TMessage[];
  startup?: Partial<TStartupConfig>;
}

function show({
  choice,
  composer,
  projectFiles,
  excluded = [],
  listed = false,
  rows = messages,
  latest = 'reply',
  startup = { fileSearchOffered: true },
  endpoint = 'openAI',
}: Case) {
  const client = new QueryClient();
  const read = jest
    .mocked(dataService.getFileExclusion)
    .mockReset()
    .mockResolvedValue({ excludedFiles: excluded });
  client.setQueryData([QueryKeys.messages, conversationId], rows);
  if (listed) {
    client.setQueryData([QueryKeys.fileExclusion, conversationId], { excludedFiles: excluded });
  }
  client.setQueryData([QueryKeys.project, 'project-1'], { file_ids: projectFiles });
  jest
    .spyOn(dataProvider, 'useGetStartupConfig')
    .mockReturnValue({ data: startup } as ReturnType<typeof dataProvider.useGetStartupConfig>);
  jest.spyOn(Providers, 'useFileMapContext').mockReturnValue(fileMap);
  jest.spyOn(Providers, 'useChatContext').mockReturnValue({
    latestMessageId: latest,
    files: new Map(composer ? [[composer, { file_id: composer } as ExtendedFile]] : []),
    conversation: { conversationId, endpoint, chatProjectId: 'project-1' } as TConversation,
  } as ReturnType<typeof Providers.useChatContext>);
  const agent: TEphemeralAgent = { file_search: choice };
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <RecoilRoot
        initializeState={({ set }) => set(ephemeralAgentByConvoId(conversationId), agent)}
      >
        {children}
      </RecoilRoot>
    </QueryClientProvider>
  );
  return { read, ...renderHook(() => useSearchableFiles(), { wrapper }) };
}

describe('useSearchableFiles', () => {
  afterEach(() => {
    permitted = true;
    jest.restoreAllMocks();
  });

  it.each<[string, Case]>([
    ['a file of an earlier message', {}],
    ['a file of the project', { projectFiles: ['any'] }],
  ])('is off for a role that may not search, which asks for nothing: %s', (_label, input) => {
    permitted = false;
    const { read, result } = show(input);
    expect(result.current).toBe(false);
    expect(read).not.toHaveBeenCalled();
  });

  it.each<[string, Case, boolean]>([
    ['a file of an earlier message', {}, true],
    ['a file in the message being written', { latest: 'sibling', composer: 'cleared' }, true],
    ['a file of the project', { latest: 'sibling', projectFiles: ['any'] }, true],
    ['a file only in another branch', { latest: 'sibling' }, false],
    ['a file not kept for search', { latest: 'sibling', composer: 'plain' }, false],
    ['a file left out of the chat', { excluded: ['indexed'], listed: true }, false],
    ['a choice of the person', { choice: false }, false],
    ['a saved agent', { endpoint: 'agents' }, false],
    ['a deployment that offers no search', { startup: { fileSearchOffered: false } }, false],
    ['an older server, which does not say', { startup: { ragEnabled: true } }, false],
  ])('knows %s', (_label, input, expected) => {
    expect(show(input).result.current).toBe(expected);
  });

  it('asks which files the chat leaves out, and shows nothing if they all are', async () => {
    const { read, result } = show({ excluded: ['indexed'] });
    await waitFor(() => expect(result.current).toBe(false));
    expect(read.mock.calls).toEqual([[conversationId]]);
  });

  it('stays on while one file is not left out', async () => {
    const { read, result } = show({ excluded: ['indexed'], composer: 'cleared' });
    await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    expect(result.current).toBe(true);
  });

  it.each<[string, Case]>([
    ['somebody chose', { choice: true }],
    ['there is no file to search', { latest: 'sibling' }],
    ['the project has files, which no chat leaves out', { projectFiles: ['any'] }],
    ['a saved agent answers', { endpoint: 'agents' }],
  ])('asks for nothing when %s', (_label, input) => {
    expect(show(input).read).not.toHaveBeenCalled();
  });

  it('does not look at the messages once somebody chose', () => {
    const rows = [...messages];
    const find = jest.spyOn(rows, 'find');
    show({ choice: true, rows });
    expect(find).not.toHaveBeenCalled();
  });
});
