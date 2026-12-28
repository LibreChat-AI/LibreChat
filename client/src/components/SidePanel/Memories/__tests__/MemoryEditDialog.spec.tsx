import { fireEvent, render, screen } from '@testing-library/react';
import type { TUserMemory } from 'librechat-data-provider';
import MemoryEditDialog from '../MemoryEditDialog';

const mockUpdateMemory = jest.fn();
const mockShowToast = jest.fn();
let mockMemories: TUserMemory[] = [];
let mockTotalTokens = 12;
let mockTokenLimit = 10000;
let mockSaving = false;

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useHasAccess: () => true,
  useClockFormat: () => false,
}));

jest.mock('~/data-provider', () => ({
  useUpdateMemoryMutation: () => ({
    mutate: mockUpdateMemory,
    isLoading: mockSaving,
  }),
  useMemoriesQuery: () => ({
    data: {
      memories: mockMemories,
      totalTokens: mockTotalTokens,
      tokenLimit: mockTokenLimit,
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
    mockTotalTokens = 12;
    mockTokenLimit = 10000;
    mockSaving = false;
  });

  it('keeps typed text through a list reload, and drops it after a reload while closed', () => {
    const memory: TUserMemory = {
      _id: 'mem-reload',
      key: 'favorite_editor',
      value: 'Vim',
      updated_at: '2026-12-05T12:00:00.000Z',
      tokenCount: 2,
    };
    const dialog = (current: TUserMemory, open = true) => (
      <MemoryEditDialog memory={current} open={open} onOpenChange={jest.fn()}>
        <span />
      </MemoryEditDialog>
    );
    mockMemories = [memory];
    const { rerender } = render(dialog(memory));
    fireEvent.change(screen.getByLabelText('com_ui_value'), { target: { value: 'Emacs' } });

    rerender(dialog({ ...memory }));

    expect(screen.getByLabelText('com_ui_value')).toHaveValue('Emacs');

    rerender(dialog({ ...memory }, false));
    rerender(dialog({ ...memory }));

    expect(screen.getByLabelText('com_ui_value')).toHaveValue('Vim');
  });

  it('takes no second save and no more typing while a save is running', () => {
    const memory: TUserMemory = {
      _id: 'mem-saving',
      key: 'favorite_editor',
      value: 'Vim',
      updated_at: '2026-12-05T12:00:00.000Z',
      tokenCount: 2,
    };
    mockMemories = [memory];
    mockSaving = true;

    render(
      <MemoryEditDialog memory={memory} open={true} onOpenChange={jest.fn()}>
        <span />
      </MemoryEditDialog>,
    );
    fireEvent.keyDown(screen.getByLabelText('com_ui_value'), { key: 'Enter', ctrlKey: true });

    expect(mockUpdateMemory).not.toHaveBeenCalled();
    expect(screen.getByLabelText('com_ui_value')).toHaveAttribute('readonly');
    expect(screen.getByLabelText('com_ui_key')).toHaveAttribute('readonly');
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

  it('caps usage at 100% without Infinity or negative percentages when a pool is over the limit', () => {
    const edited: TUserMemory = {
      _id: 'mem-1',
      key: 'preferred_style',
      value: 'Concise summaries.',
      updated_at: '2026-12-05T12:00:00.000Z',
      tokenCount: 60,
    };
    const other: TUserMemory = {
      _id: 'mem-2',
      key: 'archived_context',
      value: 'Archived context.',
      updated_at: '2026-12-05T12:00:00.000Z',
      tokenCount: 100,
    };
    mockTokenLimit = 100;
    mockTotalTokens = 160;
    mockMemories = [edited, other];

    render(
      <MemoryEditDialog memory={edited} open={true} onOpenChange={jest.fn()}>
        <span />
      </MemoryEditDialog>,
    );

    const badge = screen.getByRole('button', { name: /com_ui_usage/ });
    expect(badge).toHaveTextContent('100% com_ui_used');
    expect(badge.textContent).not.toContain('Infinity');
    expect(badge.textContent).not.toContain('-');
  });

  it('uses the agent pool rather than the personal pool for an agent-scoped memory', () => {
    const personal: TUserMemory = {
      _id: 'mem-personal',
      key: 'personal_notes',
      value: 'Personal context.',
      updated_at: '2026-12-05T12:00:00.000Z',
      tokenCount: 160,
    };
    const agentMemory: TUserMemory = {
      _id: 'mem-agent',
      agentId: 'agent-1',
      key: 'release_checklist',
      value: 'Verify changelog.',
      updated_at: '2026-12-05T12:00:00.000Z',
      tokenCount: 25,
    };
    mockTokenLimit = 100;
    mockTotalTokens = 160;
    mockMemories = [personal, agentMemory];

    render(
      <MemoryEditDialog memory={agentMemory} open={true} onOpenChange={jest.fn()}>
        <span />
      </MemoryEditDialog>,
    );

    const badge = screen.getByRole('button', { name: /com_ui_usage/ });
    expect(badge).toHaveTextContent('25% com_ui_used');
  });
});
