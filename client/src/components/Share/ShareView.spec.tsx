import { useContext } from 'react';
import { RecoilRoot } from 'recoil';
import userEvent from '@testing-library/user-event';
import { fireEvent, render, screen } from '@testing-library/react';
import type { TMessage } from 'librechat-data-provider';
import { ConversationFilesContext } from '~/Providers/MediaContext';
import { ShareHeader, SharedLinkUnavailable } from './ShareView';
import { ShareMessagesProvider } from './ShareMessagesProvider';

const defaultProps = {
  title: 'Shared conversation',
  formattedDate: 'August 27, 2026',
  theme: 'system',
  langcode: 'en-US',
  settingsLabel: 'Settings',
  continueLabel: 'Continue chat',
  langfuseSessionLabel: 'View session in Langfuse',
  isContinuing: false,
  onContinue: jest.fn(),
  onThemeChange: jest.fn(),
  onLangChange: jest.fn(),
};

describe('ShareHeader', () => {
  it('shows the Langfuse session as an external link when supplied', () => {
    const url = 'https://cloud.langfuse.com/project/project-1/sessions/conversation-1';

    render(<ShareHeader {...defaultProps} langfuseSessionUrl={url} />);

    const link = screen.getByRole('link', { name: 'View session in Langfuse' });
    expect(link).toHaveAttribute('href', url);
    expect(link).toHaveAttribute('target', '_blank');
    expect(link.parentElement).toHaveClass('flex-wrap');
  });

  it('omits the Langfuse action when the server does not supply a session', () => {
    render(<ShareHeader {...defaultProps} />);

    expect(
      screen.queryByRole('link', { name: 'View session in Langfuse' }),
    ).not.toBeInTheDocument();
  });

  it('keeps Settings inline in the action row with Continue instead of absolute positioning', () => {
    render(<ShareHeader {...defaultProps} />);

    const continueButton = screen.getByRole('button', { name: 'Continue chat' });
    const settingsButton = screen.getByRole('button', { name: 'Settings' });

    expect(settingsButton.parentElement).toBe(continueButton.parentElement);
    expect(settingsButton).not.toHaveClass('absolute', 'inset-e-4', 'bottom-4');
    expect(settingsButton).toHaveClass('size-theme-button', 'shrink-0');
    expect(continueButton).toHaveClass('max-w-full', 'whitespace-normal', 'md:whitespace-nowrap');
  });

  it('shows the Settings label once the md desktop media query matches', () => {
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = jest.fn().mockImplementation((query: string) => ({
      matches: query === '(min-width: 48rem)',
      media: query,
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
    }));
    try {
      render(<ShareHeader {...defaultProps} />);
      const settingsButton = screen.getByRole('button', { name: 'Settings' });
      expect(settingsButton).toHaveTextContent('Settings');
      expect(settingsButton).toHaveClass('h-theme-button', 'shrink-0');
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it('opens the Settings dialog from the inline trigger and disables Continue while forking', async () => {
    const user = userEvent.setup();
    render(
      <RecoilRoot>
        <ShareHeader {...defaultProps} isContinuing={true} />
      </RecoilRoot>,
    );

    expect(screen.getByRole('button', { name: 'Continue chat' })).toBeDisabled();

    await user.click(screen.getByRole('button', { name: 'Settings' }));
    expect(await screen.findByRole('dialog', { name: 'Settings' })).toBeInTheDocument();
  });
});

describe('SharedLinkUnavailable', () => {
  it('lets the viewer retry a broken shared-link load', () => {
    const onRetry = jest.fn();

    render(
      <SharedLinkUnavailable
        message="Shared link not found"
        retryLabel="Retry"
        isRetrying={false}
        onRetry={onRetry}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('disables retry while the shared link is refetching', () => {
    render(
      <SharedLinkUnavailable
        message="Shared link not found"
        retryLabel="Retry"
        isRetrying={true}
        onRetry={jest.fn()}
      />,
    );

    expect(screen.getByRole('button', { name: 'Retry' })).toBeDisabled();
  });
});

describe('ShareMessagesProvider', () => {
  it('publishes conversation files from shared messages', () => {
    function Probe() {
      const files = useContext(ConversationFilesContext);
      const map = files && 'byName' in files ? files.byName : files;
      return <div data-testid="shared-files">{[...(map?.keys() ?? [])].join(',')}</div>;
    }

    const messages = [
      {
        messageId: 'm1',
        attachments: [{ filename: 'deck.pptx', filepath: '/api/share/s1/files/f1', file_id: 'f1' }],
      },
      { messageId: 'm2', text: 'Here it is again' },
    ] as unknown as TMessage[];

    render(
      <ShareMessagesProvider messages={messages}>
        <Probe />
      </ShareMessagesProvider>,
    );

    expect(screen.getByTestId('shared-files')).toHaveTextContent('deck.pptx');
  });
});
