import { fireEvent, render, screen } from '@testing-library/react';
import MemoryCreateDialog from '../MemoryCreateDialog';

const mockCreateMemory = jest.fn();
let mockCreating = false;

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useHasAccess: () => true,
}));

jest.mock('~/data-provider', () => ({
  useCreateMemoryMutation: () => ({ mutate: mockCreateMemory, isLoading: mockCreating }),
  useMemoriesQuery: () => ({ data: { memories: [] } }),
}));

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: jest.fn() }),
}));

describe('MemoryCreateDialog', () => {
  it('takes no second save and no more typing while a memory is being created', () => {
    const dialog = () => (
      <MemoryCreateDialog open={true} onOpenChange={jest.fn()}>
        <span />
      </MemoryCreateDialog>
    );
    const { rerender } = render(dialog());
    fireEvent.change(screen.getByLabelText('com_ui_key'), { target: { value: 'editor' } });
    fireEvent.change(screen.getByLabelText('com_ui_value'), { target: { value: 'Vim' } });

    mockCreating = true;
    rerender(dialog());
    fireEvent.keyDown(screen.getByLabelText('com_ui_value'), { key: 'Enter', ctrlKey: true });

    expect(mockCreateMemory).not.toHaveBeenCalled();
    expect(screen.getByLabelText('com_ui_value')).toHaveAttribute('readonly');
    expect(screen.getByLabelText('com_ui_key')).toHaveAttribute('readonly');
  });
});
