import { fireEvent, render, screen } from '@testing-library/react';
import type { TUserMemory } from 'librechat-data-provider';
import MemoryEditDialog from '../MemoryEditDialog';

const mockUpdateMemory = jest.fn();
const mockShowToast = jest.fn();
let mockMemories: TUserMemory[] = [];

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useHasAccess: () => true,
  useClockFormat: () => false,
}));

jest.mock('~/data-provider', () => ({
  useUpdateMemoryMutation: () => ({
    mutate: mockUpdateMemory,
    isLoading: false,
  }),
  useMemoriesQuery: () => ({
    data: {
      memories: mockMemories,
      totalTokens: 12,
      tokenLimit: 10000,
    },
  }),
}));

jest.mock('@librechat/client', () => {
  const actual = jest.requireActual('@librechat/client');
  return {
    ...actual,
    useToastContext: () => ({ showToast: mockShowToast }),
  };
});

describe('MemoryEditDialog', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockMemories = [];
  });

  it('allows editing and saving a memory whose key contains digits', () => {
    const memory: TUserMemory = {
      _id: 'mem-v2',
      key: 'pull_request_feature_final_status_v2',
      value: 'PR is waiting for review.',
      updated_at: '2026-12-05T12:00:00.000Z',
      tokenCount: 8,
    };
    mockMemories = [memory];

    render(
      <MemoryEditDialog memory={memory} open={true} onOpenChange={jest.fn()}>
        <span />
      </MemoryEditDialog>,
    );

    const keyInput = screen.getByLabelText('com_ui_key');
    const valueInput = screen.getByLabelText('com_ui_value');
    const saveButton = screen.getByRole('button', { name: 'com_ui_save' });

    expect(keyInput).toHaveValue('pull_request_feature_final_status_v2');
    expect(keyInput).toHaveAttribute('aria-invalid', 'false');
    expect(screen.queryByText('com_ui_memory_key_validation')).toBeNull();
    expect(saveButton).toBeEnabled();

    fireEvent.change(valueInput, { target: { value: 'PR is approved and ready to merge.' } });
    fireEvent.click(saveButton);

    expect(mockUpdateMemory).toHaveBeenCalledWith({
      key: 'pull_request_feature_final_status_v2',
      value: 'PR is approved and ready to merge.',
      agentId: undefined,
    });
  });

  it('keeps an existing legacy key editable while validating renames against the shared rule', () => {
    const memory: TUserMemory = {
      _id: 'mem-legacy',
      key: 'legacy-agent-key',
      value: 'Existing value.',
      updated_at: '2026-12-05T12:00:00.000Z',
      tokenCount: 5,
    };
    mockMemories = [memory];

    render(
      <MemoryEditDialog memory={memory} open={true} onOpenChange={jest.fn()}>
        <span />
      </MemoryEditDialog>,
    );

    const keyInput = screen.getByLabelText('com_ui_key');
    const saveButton = screen.getByRole('button', { name: 'com_ui_save' });

    expect(saveButton).toBeEnabled();
    expect(screen.queryByText('com_ui_memory_key_validation')).toBeNull();

    fireEvent.change(keyInput, { target: { value: 'legacy-agent-key-2' } });
    expect(screen.getByText('com_ui_memory_key_validation')).toBeInTheDocument();
    expect(saveButton).toBeDisabled();

    fireEvent.change(keyInput, { target: { value: 'legacy_agent_key_2' } });
    expect(screen.queryByText('com_ui_memory_key_validation')).toBeNull();
    expect(saveButton).toBeEnabled();

    fireEvent.click(saveButton);
    expect(mockUpdateMemory).toHaveBeenCalledWith({
      key: 'legacy_agent_key_2',
      originalKey: 'legacy-agent-key',
      value: 'Existing value.',
      agentId: undefined,
    });
  });
});
