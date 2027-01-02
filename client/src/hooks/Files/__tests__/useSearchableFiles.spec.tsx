import { RecoilRoot } from 'recoil';
import { renderHook } from '@testing-library/react';
import { Constants, QueryKeys } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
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
  startup?: Partial<TStartupConfig>;
}

function shows({
  choice,
  composer,
  projectFiles,
  excluded = [],
  latest = 'reply',
  startup = { fileSearchOffered: true },
  endpoint = 'openAI',
}: Case): boolean {
  const client = new QueryClient();
  client.setQueryData([QueryKeys.messages, conversationId], messages);
  client.setQueryData([QueryKeys.fileExclusion, conversationId], { excludedFiles: excluded });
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
  return renderHook(() => useSearchableFiles(), { wrapper }).result.current;
}

describe('useSearchableFiles', () => {
  afterEach(() => jest.restoreAllMocks());

  it.each<[string, Case, boolean]>([
    ['a file of an earlier message', {}, true],
    ['a file in the message being written', { latest: 'sibling', composer: 'cleared' }, true],
    ['a file of the project', { latest: 'sibling', projectFiles: ['any'] }, true],
    ['a file only in another branch', { latest: 'sibling' }, false],
    ['a file not kept for search', { latest: 'sibling', composer: 'plain' }, false],
    ['a file left out of the chat', { excluded: ['indexed'] }, false],
    ['a choice of the person', { choice: false }, false],
    ['a saved agent', { endpoint: 'agents' }, false],
    ['a deployment that offers no search', { startup: { fileSearchOffered: false } }, false],
    ['an older server, which does not say', { startup: { ragEnabled: true } }, false],
  ])('knows %s', (_label, input, expected) => {
    expect(shows(input)).toBe(expected);
  });
});
