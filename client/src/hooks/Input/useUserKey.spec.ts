import { renderHook } from '@testing-library/react';
import useRequiresKey from './useRequiresKey';
import useUserKey from './useUserKey';

jest.mock('~/data-provider', () => ({
  useGetEndpointsQuery: () => ({ data: { openAI: { userProvide: true } } }),
}));

jest.mock('~/Providers/ChatContext', () => ({
  useChatContext: () => ({ conversation: { endpoint: 'openAI' } }),
}));

let mockExpiry: string | null = null;

jest.mock('librechat-data-provider/react-query', () => ({
  useUserKeyQuery: () => ({ data: { expiresAt: mockExpiry } }),
  useUpdateUserKeysMutation: () => ({ mutateAsync: jest.fn(), isLoading: false }),
}));

it('preserves draft composition after OpenAI reports no stored key', () => {
  const { result } = renderHook(useRequiresKey);
  expect(result.current.requiresKey).toBe(false);
});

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
