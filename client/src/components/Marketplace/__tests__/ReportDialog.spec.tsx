import userEvent from '@testing-library/user-event';
import { act, render, screen } from '@testing-library/react';
import ReportDialog from '../ReportDialog';

const mockMutate = jest.fn();

jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));
jest.mock('~/data-provider', () => ({
  useReportListingMutation: () => ({
    mutate: mockMutate,
    reset: jest.fn(),
    isLoading: false,
    isError: false,
  }),
}));
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: jest.fn() }),
  Dropdown: ({ onChange }: { onChange: (value: string) => void }) => (
    <button type="button" aria-label="choose" onClick={() => onChange('spam')} />
  ),
}));

describe('ReportDialog', () => {
  it('keeps a report opened later open when an earlier send finishes', async () => {
    const user = userEvent.setup();
    const onOpenChange = jest.fn();
    const { rerender } = render(<ReportDialog id="l1" open onOpenChange={onOpenChange} />);
    await user.click(screen.getByRole('button', { name: 'choose' }));
    await user.click(screen.getByRole('button', { name: 'com_marketplace_report_send' }));
    const { onSuccess } = mockMutate.mock.calls[0][1];

    rerender(<ReportDialog id="l1" open={false} onOpenChange={onOpenChange} />);
    rerender(<ReportDialog id="l1" open onOpenChange={onOpenChange} />);
    act(() => onSuccess());

    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });

  it('submits the version viewed when opened even if a newer version arrives before send', async () => {
    mockMutate.mockClear();
    const user = userEvent.setup();
    const onOpenChange = jest.fn();
    const { rerender } = render(
      <ReportDialog id="l1" versionId="v1" open onOpenChange={onOpenChange} />,
    );
    await user.click(screen.getByRole('button', { name: 'choose' }));
    rerender(<ReportDialog id="l1" versionId="v2" open onOpenChange={onOpenChange} />);
    await user.click(screen.getByRole('button', { name: 'com_marketplace_report_send' }));

    expect(mockMutate).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'l1', versionId: 'v1' }),
      expect.any(Object),
    );
  });
});
