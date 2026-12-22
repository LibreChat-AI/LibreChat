import { renderHook } from '@testing-library/react';
import useExportShare from '../useExportShare';

const mockState = {
  canLink: false,
  canShareChats: false,
  conversation: {} as object,
  status: undefined as object | undefined,
};
const mockStatusQuery = jest.fn();
const mockShareButton = jest.fn();

jest.mock('recoil', () => ({
  ...jest.requireActual('recoil'),
  useRecoilValue: () => mockState.conversation,
}));
jest.mock('librechat-data-provider/react-query', () => ({
  useGetSharedLinkQuery: () => ({ data: undefined }),
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useHasAccess: () => mockState.canLink,
  useProjectsAccess: () => ({ canShareChats: mockState.canShareChats }),
}));
jest.mock('~/data-provider', () => ({
  useProjectChatStatusQuery: (id: string, options: { enabled: boolean }) => {
    mockStatusQuery(id, options);
    return { data: options.enabled ? mockState.status : undefined };
  },
}));
jest.mock('~/store', () => ({
  __esModule: true,
  default: { conversationByIndex: () => 'conversation' },
}));
jest.mock('~/components/Nav/ExportConversation/ExportModal', () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock('~/components/Conversations/ConvoOptions', () => ({
  ShareButton: (props: object) => {
    mockShareButton(props);
    return null;
  },
}));

const share = (isMenuOpen = true) =>
  renderHook(() => useExportShare({ isSharedButtonEnabled: true, isMenuOpen })).result.current
    .items[0].show;

beforeEach(() => {
  jest.clearAllMocks();
  Object.assign(mockState, {
    canLink: false,
    canShareChats: false,
    conversation: { conversationId: 'c-1' },
    status: undefined,
  });
});

it.each([
  ['links only', { canLink: true }, true],
  ['projects only', { canShareChats: true }, true],
  ['neither', {}, false],
])('offers Share by what the person may do: %s', (_name, access, shown) => {
  Object.assign(mockState, access);
  expect(share()).toBe(shown);
});

it('does not offer a temporary chat for a project', () => {
  mockState.canShareChats = true;
  mockState.conversation = { conversationId: 'c-1', isTemporary: true };
  expect(share()).toBe(false);
});

it('lets somebody who lost the permission end what they shared, asking only in an open menu', () => {
  mockState.status = { shared: { chatId: 's-1' } };
  expect(share(false)).toBe(false);
  expect(mockStatusQuery).toHaveBeenLastCalledWith('c-1', { enabled: false });
  expect(share()).toBe(true);
  expect(mockStatusQuery).toHaveBeenLastCalledWith('c-1', { enabled: true });
});

it('asks nothing extra of somebody who may share anyway', () => {
  mockState.canLink = true;
  share();
  expect(mockStatusQuery).toHaveBeenLastCalledWith('c-1', { enabled: false });
});
