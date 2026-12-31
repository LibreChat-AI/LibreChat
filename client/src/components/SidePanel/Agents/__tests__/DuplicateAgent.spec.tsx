import { renderHook } from '@testing-library/react';
import { useDuplicateAgentMutation } from '~/data-provider';
import { useDuplicateAgent } from '../DuplicateAgent';

const mockShowToast = jest.fn();

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: mockShowToast }),
}));
jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));
jest.mock('~/data-provider', () => ({ useDuplicateAgentMutation: jest.fn() }));

describe('useDuplicateAgent', () => {
  it.each([
    [undefined, 'com_ui_agent_duplicated', 'success'],
    [true, 'com_ui_agent_duplicated_without_prompt', 'warning'],
  ])('with an omitted prompt of %s it shows %s', (instructionsPromptOmitted, message, status) => {
    mockShowToast.mockClear();
    renderHook(() => useDuplicateAgent());
    const { onSuccess } = jest.mocked(useDuplicateAgentMutation).mock.lastCall?.[0] ?? {};
    onSuccess?.(
      { agent: { id: 'copy' }, actions: [], instructionsPromptOmitted } as never,
      { agent_id: 'source' },
      undefined,
    );
    expect(mockShowToast).toHaveBeenCalledTimes(1);
    expect(mockShowToast).toHaveBeenCalledWith(expect.objectContaining({ message, status }));
  });
});
