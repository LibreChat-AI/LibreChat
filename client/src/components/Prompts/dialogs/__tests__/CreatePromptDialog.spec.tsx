import { fireEvent, render, screen } from '@testing-library/react';
import CreatePromptDialog from '../CreatePromptDialog';

const mockNavigate = jest.fn();
const mockOnOpenChange = jest.fn();

jest.mock('react-router-dom', () => ({
  ...jest.requireActual('react-router-dom'),
  useNavigate: () => mockNavigate,
  useLocation: () => ({ search: '' }),
}));

/** The dialog is exercised by its own spec; this isolates the wrapper's contract */
jest.mock('../PromptDialog', () => ({
  __esModule: true,
  default: ({
    promptId,
    onClose,
    onCreated,
  }: {
    promptId?: string;
    onClose: () => void;
    onCreated?: (groupId: string) => void;
  }) => (
    <div role="dialog" data-new={promptId == null}>
      <button type="button" data-testid="close" onClick={onClose} />
      <button type="button" data-testid="submit" onClick={() => onCreated?.('group-123')} />
    </div>
  ),
}));

describe('CreatePromptDialog', () => {
  beforeEach(() => {
    mockNavigate.mockClear();
    mockOnOpenChange.mockClear();
  });

  test('renders the prompt dialog in its new mode when open', () => {
    render(<CreatePromptDialog open={true} onOpenChange={mockOnOpenChange} />);
    expect(screen.getByRole('dialog')).toHaveAttribute('data-new', 'true');
  });

  test('renders nothing while closed', () => {
    render(<CreatePromptDialog open={false} onOpenChange={mockOnOpenChange} />);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  test('closes and opens the new group once created, rather than a "new" page', () => {
    render(<CreatePromptDialog open={true} onOpenChange={mockOnOpenChange} />);
    fireEvent.click(screen.getByTestId('submit'));
    expect(mockOnOpenChange).toHaveBeenCalledWith(false);
    expect(mockNavigate).toHaveBeenCalledWith('?promptId=group-123', { replace: true });
  });

  test('closes without navigating when dismissed', () => {
    render(<CreatePromptDialog open={true} onOpenChange={mockOnOpenChange} />);
    fireEvent.click(screen.getByTestId('close'));
    expect(mockOnOpenChange).toHaveBeenCalledWith(false);
    expect(mockNavigate).not.toHaveBeenCalled();
  });
});
