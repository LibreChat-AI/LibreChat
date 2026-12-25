import { renderHook } from '@testing-library/react';
import useRequiresKey from './useRequiresKey';
import useUserKey from './useUserKey';

let mockEndpoint: { userProvide: boolean; userProvideURL?: boolean } = { userProvide: true };

jest.mock('~/data-provider', () => ({
  useGetEndpointsQuery: () => ({ data: { openAI: mockEndpoint } }),
}));

jest.mock('~/Providers/ChatContext', () => ({
  useChatContext: () => ({ conversation: { endpoint: 'openAI' } }),
}));

let mockExpiry: string | null = null;
let mockStatus = true;

jest.mock('librechat-data-provider/react-query', () => ({
  useUserKeyQuery: () => ({ data: mockStatus ? { expiresAt: mockExpiry } : undefined }),
  useUpdateUserKeysMutation: () => ({ mutateAsync: jest.fn(), isLoading: false }),
}));

it('preserves draft composition after OpenAI reports no stored key', () => {
  const { result } = renderHook(useRequiresKey);
  expect(result.current.requiresKey).toBe(false);
});

it.each([
  { userProvideURL: true, expected: true },
  { userProvideURL: false, expected: false },
])(
  'requires a key for a server key with a user-provided address: $userProvideURL',
  ({ userProvideURL, expected }) => {
    mockEndpoint = { userProvide: false, userProvideURL };
    mockStatus = false;
    try {
      const { result } = renderHook(useRequiresKey);
      expect(result.current.requiresKey).toBe(expected);
    } finally {
      mockEndpoint = { userProvide: true };
      mockStatus = true;
    }
  },
);

it.each(['assistants', 'azureAssistants'])('reports a missing %s archive key as unset', (name) => {
  const { result } = renderHook(() => useUserKey(name));
  expect(result.current.getExpiry()).toBeUndefined();
});

it('recognizes an archive key that never expires', () => {
  mockExpiry = 'never';
  try {
    const { result } = renderHook(() => useUserKey('assistants'));
    expect(result.current.getExpiry()).toBe('never');
  } finally {
    mockExpiry = null;
  }
});
