/**
 * @jest-environment jsdom
 */
import { render, screen } from '@testing-library/react';
import type { TMessage } from 'librechat-data-provider';
import { createMessagesHost } from '../../../__fixtures__/messagesHost';
import { MessagesHostProvider } from '../../../react/messages/host';
import { initEnglish } from '../../../__fixtures__/i18n';
import MessageRow from '../MessageRow';

jest.mock('../MessageTimestamp', () => ({
  __esModule: true,
  default: ({ className }: { className?: string }) => (
    <span data-testid="message-timestamp" className={className} />
  ),
}));

beforeAll(initEnglish);

const host = createMessagesHost({ renderFiles: () => <button data-testid="attached-file" /> });

const MESSAGE_BODY = 'Message body';
const attachedMessage = (overrides: Partial<TMessage> = {}) =>
  ({
    messageId: 'message-1',
    isCreatedByUser: true,
    text: MESSAGE_BODY,
    files: [{ file_id: 'file-1', filename: 'notes.txt', type: 'text/plain' }],
    ...overrides,
  }) as TMessage;

const renderRow = ({
  isCreatedByUser,
  message,
  hasParallelContent = false,
  fullWidth = false,
  isEditing = false,
  systemLabel,
  showAuthor,
  outlined,
}: {
  isCreatedByUser: boolean;
  message?: TMessage;
  hasParallelContent?: boolean;
  fullWidth?: boolean;
  isEditing?: boolean;
  systemLabel?: string;
  showAuthor?: boolean;
  outlined?: boolean;
}) =>
  render(
    <MessagesHostProvider host={host}>
      <MessageRow
        id="message-1"
        message={message}
        label={isCreatedByUser ? 'You' : 'Assistant'}
        hoverLabel={isCreatedByUser ? undefined : 'gpt-5.6'}
        icon={<span data-testid="message-icon" />}
        footer={<div data-testid="message-actions" />}
        ariaLabel={isCreatedByUser ? 'User message' : 'Assistant message'}
        headerPrefix="Message from "
        isCreatedByUser={isCreatedByUser}
        hasParallelContent={hasParallelContent}
        fullWidth={fullWidth}
        isEditing={isEditing}
        systemLabel={systemLabel}
        showAuthor={showAuthor}
        outlined={outlined}
      >
        <p>{MESSAGE_BODY}</p>
      </MessageRow>
    </MessagesHostProvider>,
  );

describe('MessageRow', () => {
  it('places right-aligned attachments before and outside the text bubble', () => {
    renderRow({ isCreatedByUser: true, message: attachedMessage() });

    const attachments = screen.getByTestId('message-attachments');
    const body = screen.getByTestId('message-body');
    expect(attachments).toHaveClass('items-end', 'max-w-full');
    expect(attachments).toContainElement(screen.getByTestId('attached-file'));
    expect(body).not.toContainElement(attachments);
    expect(attachments.nextElementSibling).toBe(body);
    expect(body).toHaveClass('bg-surface-user-message');
    expect(screen.getByTestId('message-actions')).toBeInTheDocument();
  });

  it.each([
    { text: '' },
    { text: '  ', content: [{ type: 'text', text: '' }] },
    { text: '', content: [{ type: 'text', text: { value: '', annotations: [] } }] },
  ] as Partial<TMessage>[])(
    'does not leave an empty bubble for attachments-only messages: %j',
    (overrides) => {
      renderRow({ isCreatedByUser: true, message: attachedMessage(overrides) });

      expect(screen.getByTestId('attached-file')).toBeInTheDocument();
      expect(screen.queryByTestId('message-body')).not.toBeInTheDocument();
      expect(screen.getByTestId('message-actions')).toBeInTheDocument();
    },
  );

  it.each([
    { content: [{ type: 'text', text: { value: 'Assistant prompt', annotations: [] } }] },
    { quotes: ['Excerpt'] },
    { manualSkills: ['review'] },
    { alwaysAppliedSkills: ['review'] },
    { error: true },
    { unfinished: true },
  ] as Partial<TMessage>[])('keeps the bubble for non-text message content: %j', (overrides) => {
    renderRow({ isCreatedByUser: true, message: attachedMessage({ text: '', ...overrides }) });
    expect(screen.getByTestId('message-body')).toHaveClass('bg-surface-user-message');
  });

  it.each([
    { isCreatedByUser: true, isEditing: true },
    { isCreatedByUser: false },
    { isCreatedByUser: true, systemLabel: 'System' },
  ])('does not add an attachment strip to editors, assistant or system rows: %j', (props) => {
    renderRow({ ...props, message: attachedMessage() });
    expect(screen.queryByTestId('attached-file')).not.toBeInTheDocument();
    expect(screen.getByTestId('message-body')).toBeInTheDocument();
  });

  it('draws a prompt’s files with the package’s own when the host names no renderer', () => {
    const files = [
      {
        file_id: 'file-1',
        filename: 'notes.txt',
        type: 'text/plain',
        filepath: '/files/notes.txt',
      },
      {
        file_id: 'file-2',
        filename: 'chart.png',
        type: 'image/png',
        filepath: '/images/chart.png',
        width: 2,
        height: 2,
      },
    ] as TMessage['files'];
    render(
      <MessagesHostProvider host={createMessagesHost({ renderFiles: undefined })}>
        <MessageRow
          id="message-1"
          message={attachedMessage({ files })}
          label="You"
          icon={<span />}
          footer={null}
          ariaLabel="User message"
          headerPrefix="Message from "
          isCreatedByUser
        >
          <p>{MESSAGE_BODY}</p>
        </MessageRow>
      </MessagesHostProvider>,
    );

    const attachments = screen.getByTestId('message-attachments');
    expect(attachments).toHaveTextContent('notes.txt');
    expect(attachments.querySelector('img')).toHaveAttribute(
      'src',
      expect.stringContaining('/images/chart.png'),
    );
  });

  it('renders a system row in the transcript under a visible heading', () => {
    renderRow({ isCreatedByUser: true, systemLabel: 'System' });

    const row = screen.getByLabelText('User message');
    const messageSurface = screen.getByText(MESSAGE_BODY).parentElement;
    const heading = screen.getByRole('heading', { name: 'System' });

    expect(row).toHaveClass('items-start');
    expect(row.querySelector('[data-system-turn]')).not.toHaveClass('items-end');
    expect(messageSurface).toHaveClass('w-full');
    expect(messageSurface).not.toHaveClass('bg-surface-user-message');
    expect(heading).not.toHaveClass('sr-only');
    expect(screen.queryByText('You')).not.toBeInTheDocument();
    expect(screen.getByTestId('message-actions')).toBeInTheDocument();
  });

  it('excludes System output from the assistant code shortcut selector', () => {
    renderRow({ isCreatedByUser: true, systemLabel: 'System' });
    expect(screen.getByLabelText('User message').querySelector('.agent-turn')).toBeNull();
  });

  it('keeps System events on the transcript side', () => {
    renderRow({ isCreatedByUser: true, systemLabel: 'System' });
    expect(screen.getByLabelText('User message')).not.toHaveClass('justify-end');
  });

  it('does not wrap System content in a user bubble', () => {
    renderRow({ isCreatedByUser: true, systemLabel: 'System' });
    expect(screen.getByTestId('message-body')).not.toHaveClass('border');
  });

  it('names another author of a user-side turn with the agent header, mirrored', () => {
    renderRow({ isCreatedByUser: true, showAuthor: true });

    const row = screen.getByLabelText('User message');
    const heading = screen.getByRole('heading', { name: 'Message from You' });
    const messageSurface = screen.getByText(MESSAGE_BODY).parentElement;

    /** The user's position and filled bubble, under the same visible
     *  avatar-and-name line an agent turn carries — closed toward the bubble. */
    expect(row).toHaveClass('justify-end');
    expect(heading).not.toHaveClass('sr-only');
    expect(heading).toHaveClass('justify-end', 'text-sm', 'font-semibold');
    expect(heading).toContainElement(screen.getByTestId('message-icon'));
    expect(screen.getByTestId('message-icon').parentElement).toHaveClass('size-6');
    expect(heading.lastElementChild).toHaveTextContent('You');
    expect(messageSurface).toHaveClass('bg-surface-user-message');
    expect(messageSurface).not.toHaveClass('border');
  });

  it('outlines a delivered user-side turn without a system heading', () => {
    renderRow({ isCreatedByUser: true, showAuthor: true, outlined: true });

    const messageSurface = screen.getByText(MESSAGE_BODY).parentElement;

    expect(messageSurface).toHaveClass('border', 'border-border-medium');
    expect(messageSurface).not.toHaveClass('bg-surface-user-message');
    expect(screen.getByRole('heading', { name: 'Message from You' })).toBeVisible();
  });

  it('keeps the rail clearance off the user bubble and on the controls around it', () => {
    renderRow({ isCreatedByUser: true, message: attachedMessage() });

    const userTurn = screen.getByLabelText('User message').querySelector('.user-turn');
    const claims = (element: Element | null | undefined) =>
      element?.className.includes('data-message-nav') === true;

    /** The bubble stays at the column's end; the rail's box only has to be cleared by what a
     *  reader presses: the attached files and the action row. */
    expect(claims(userTurn)).toBe(false);
    expect(claims(screen.getByText(MESSAGE_BODY).parentElement)).toBe(false);
    expect(claims(screen.getByTestId('message-attachments'))).toBe(true);
    expect(claims(screen.getByTestId('message-actions').parentElement)).toBe(true);
  });

  it('does not move an assistant turn for the rail, whose actions start at the column', () => {
    renderRow({ isCreatedByUser: false });

    expect(screen.getByTestId('message-actions').parentElement?.className).not.toContain(
      'data-message-nav',
    );
  });

  it('renders user content as a right-aligned semantic surface without a visible avatar', () => {
    renderRow({ isCreatedByUser: true });

    const row = screen.getByLabelText('User message');
    const userTurn = row.querySelector('.user-turn');
    const messageSurface = screen.getByText(MESSAGE_BODY).parentElement;

    expect(row).toHaveAttribute('role', 'group');
    expect(row).toHaveClass('justify-end');
    expect(userTurn).toHaveClass('items-end');
    expect(messageSurface).toHaveClass('bg-surface-user-message', 'rounded-theme-surface');
    expect(screen.queryByTestId('message-icon')).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { hidden: true })).toHaveClass('sr-only');
  });

  it('keeps assistant identity visible beside an open reading column', () => {
    renderRow({ isCreatedByUser: false });

    const row = screen.getByLabelText('Assistant message');

    expect(row.querySelector('.agent-turn')).toHaveClass('flex-1');
    expect(screen.getByTestId('message-icon')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /Assistant/ })).toBeVisible();
  });

  it('carries the assistant avatar inside the heading without naming it', () => {
    renderRow({ isCreatedByUser: false });

    const avatar = screen.getByTestId('message-icon').parentElement;

    /** The accessible name resolves only when `aria-hidden` excludes the avatar. */
    expect(
      screen.getByRole('heading', { name: 'Message from Assistant Model: gpt-5.6' }),
    ).toContainElement(screen.getByTestId('message-icon'));
    expect(avatar).toHaveAttribute('aria-hidden', 'true');
    expect(avatar).toHaveClass('size-6');
    expect(avatar).not.toHaveClass('md:absolute', 'md:left-0');
  });

  it('keeps the icon and provider name on the message content edge', () => {
    renderRow({ isCreatedByUser: false });

    const row = screen.getByLabelText('Assistant message');
    const agentTurn = row.querySelector('.agent-turn');

    expect(agentTurn).not.toHaveClass('md:ps-9', 'ps-9');
    expect(row).not.toHaveClass('gap-3');
    expect(row.children).toHaveLength(1);
    expect(screen.getAllByTestId('message-icon')).toHaveLength(1);
  });

  it('puts icon, name, and datetime on one bar across the message column', () => {
    renderRow({ isCreatedByUser: false });

    const heading = screen.getByRole('heading', { name: 'Message from Assistant Model: gpt-5.6' });

    expect(heading).toHaveClass('w-full', 'gap-2');
    expect(screen.getByTestId('message-timestamp')).toHaveClass('ms-auto');
  });

  it('keeps the model name ready to replace the provider on hover', () => {
    renderRow({ isCreatedByUser: false });

    expect(screen.getByText('Assistant')).toBeVisible();
    expect(screen.getByText('gpt-5.6')).toHaveAttribute('aria-hidden', 'true');
  });

  /* The crossfade is pointer-only, so the header bar has to name the model in
     the heading itself rather than leave it behind a hover. */
  it('names the model in the heading for assistive technology', () => {
    renderRow({ isCreatedByUser: false });

    expect(
      screen.getByRole('heading', { name: 'Message from Assistant Model: gpt-5.6' }),
    ).toBeVisible();
  });

  it('preserves the assistant turn marker for parallel content', () => {
    renderRow({ isCreatedByUser: false, hasParallelContent: true });

    const row = screen.getByLabelText('Assistant message');

    expect(row.querySelector('.agent-turn')).toHaveClass('w-full');
    expect(screen.queryByTestId('message-icon')).not.toBeInTheDocument();
    expect(screen.queryByRole('heading')).not.toBeInTheDocument();
  });

  it('expands an edited user message without nesting the editor in a bubble', () => {
    renderRow({ isCreatedByUser: true, isEditing: true });

    const row = screen.getByLabelText('User message');
    const messageSurface = screen.getByTestId('message-body');

    expect(row.querySelector('.user-turn')).toHaveClass('w-full');
    expect(messageSurface).toHaveClass('w-full');
    expect(messageSurface).not.toHaveClass('bg-surface-user-message');
  });

  it('expands an edited assistant message to full width', () => {
    renderRow({ isCreatedByUser: false, isEditing: true });

    const row = screen.getByLabelText('Assistant message');
    const messageSurface = screen.getByTestId('message-body');

    expect(row.querySelector('.agent-turn')).toHaveClass('w-full');
    expect(row.querySelector('.agent-turn')).not.toHaveClass('md:ps-9');
    expect(messageSurface).toHaveClass('w-full');
  });

  it('matches the chat form reading width', () => {
    renderRow({ isCreatedByUser: false });

    expect(screen.getByLabelText('Assistant message')).toHaveClass(
      'sm:px-2',
      'md:max-w-3xl',
      'xl:max-w-4xl',
    );
  });

  it('allows the maximized preference to use the full conversation width without max-width transitions', () => {
    const { rerender } = renderRow({ isCreatedByUser: false, fullWidth: false });
    const row = screen.getByLabelText('Assistant message');
    expect(row).not.toHaveClass('transition-max-width', 'duration-theme-normal');

    rerender(
      <MessagesHostProvider host={host}>
        <MessageRow
          id="message-1"
          label="Assistant"
          hoverLabel="gpt-5.6"
          icon={<span data-testid="message-icon" />}
          footer={<div data-testid="message-actions" />}
          ariaLabel="Assistant message"
          headerPrefix="Message from "
          isCreatedByUser={false}
          fullWidth
        >
          <p>{MESSAGE_BODY}</p>
        </MessageRow>
      </MessagesHostProvider>,
    );

    expect(row).toHaveClass('max-w-full');
    expect(row).not.toHaveClass('transition-max-width', 'duration-theme-normal');
  });

  it('renders a label adornment right after the author name', () => {
    render(
      <MessageRow
        id="message-1"
        label="Official Agent"
        labelAdornment={<span role="img" aria-label="Official" />}
        icon={<span data-testid="message-icon" />}
        footer={<div data-testid="message-actions" />}
        ariaLabel="Assistant message"
        isCreatedByUser={false}
      >
        {MESSAGE_BODY}
      </MessageRow>,
    );

    const heading = screen.getByRole('heading', { level: 2 });
    const name = screen.getByText('Official Agent');
    const badge = screen.getByRole('img', { name: 'Official' });
    expect(heading).toContainElement(badge);
    expect(name.compareDocumentPosition(badge) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(badge.parentElement?.previousElementSibling).toBe(name);
  });
});
