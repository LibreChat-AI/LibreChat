import axios from 'axios';
import { render } from '@testing-library/react';
import { InstructionsPromptErrorCode } from 'librechat-data-provider';
import { useRevertAgentVersionMutation } from '~/data-provider';
import VersionPanel from '../VersionPanel';

const mockShowToast = jest.fn();

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: mockShowToast }),
}));
jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));
jest.mock('~/data-provider', () => ({
  useGetExpandedAgentByIdQuery: () => ({ data: undefined }),
  useGetAgentVersionsQuery: () => ({ data: [], isLoading: false, error: null, refetch: jest.fn() }),
  useRevertAgentVersionMutation: jest.fn(() => ({ mutate: jest.fn() })),
}));
jest.mock('../VersionContent', () => ({ __esModule: true, default: () => null }));
jest.mock('~/Providers', () => ({
  useAgentPanelContext: () => ({ agent_id: 'agent-1', setActivePanel: jest.fn() }),
}));

describe('a refused restore', () => {
  it.each([
    [403, InstructionsPromptErrorCode.FORBIDDEN, 'com_ui_agent_version_restore_prompt_forbidden'],
    [403, undefined, 'com_ui_agent_version_restore_error'],
    [413, undefined, 'com_ui_agent_version_restore_too_large'],
    [500, InstructionsPromptErrorCode.VALIDATION_FAILED, 'com_ui_agent_version_restore_error'],
  ])('with status %s and code %s shows %s', (status, code, message) => {
    mockShowToast.mockClear();
    render(<VersionPanel />);
    const options = jest.mocked(useRevertAgentVersionMutation).mock.lastCall?.[0];
    const error = Object.assign(new axios.AxiosError('refused'), {
      response: { status, data: { code } },
    });
    options?.onError?.(error, { agent_id: 'agent-1', version_index: 0 }, undefined);
    expect(mockShowToast).toHaveBeenCalledWith({ message, status: 'error' });
  });
});
