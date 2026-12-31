import '@testing-library/jest-dom';
import { render, screen, fireEvent } from '@testing-library/react';
import { ErrorCard } from './ErrorCard';

jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

describe('ErrorCard', () => {
  it('keeps focus and blocks activation, including native form submission, while busy', () => {
    let submitted = false;
    const form = (busy: boolean) => (
      <>
        <form
          id="save"
          onSubmit={(event) => {
            event.preventDefault();
            submitted = true;
          }}
        />
        <ErrorCard
          inline
          message="Save failed"
          action={{
            label: 'Retry',
            type: 'submit',
            form: 'save',
            'aria-busy': busy,
            disabled: busy,
          }}
        />
      </>
    );
    const { rerender } = render(form(false));
    const retry = screen.getByRole('button', { name: 'Retry' });
    retry.focus();
    rerender(form(true));
    expect(screen.getByRole('button', { name: 'com_agents_error_retrying' })).toHaveFocus();
    fireEvent.click(retry);
    expect(submitted).toBe(false);
    rerender(form(false));
    fireEvent.click(retry);
    expect(submitted).toBe(true);
  });

  it('ignores a second press in a double click without disabling the next retry', async () => {
    let status = 'idle';
    const retry = () => {
      status = status === 'idle' ? 'requested' : 'repeated';
    };
    render(<ErrorCard message="Failed" action={{ label: 'Retry', onClick: retry }} />);
    const button = screen.getByRole('button', { name: 'Retry' });
    fireEvent.click(button, { detail: 1 });
    await Promise.resolve();
    fireEvent.click(button, { detail: 2 });
    expect(status).toBe('requested');
    fireEvent.click(button, { detail: 1 });
    expect(status).toBe('repeated');
  });

  it('offers the refresh hint only for a confirmed manual retry failure', () => {
    const { rerender } = render(<ErrorCard message="Could not load models" />);
    expect(screen.queryByText('com_ui_retry_refresh_hint')).not.toBeInTheDocument();
    rerender(<ErrorCard message="Could not load models" manualRetryFailed />);
    expect(screen.getByRole('alert')).toHaveTextContent('com_ui_retry_refresh_hint');
  });

  it('omits role="alert" when quiet is set', () => {
    render(<ErrorCard inline quiet message="Quiet failure" />);
    expect(screen.getByText('Quiet failure')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
