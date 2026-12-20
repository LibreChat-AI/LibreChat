import React from 'react';
import userEvent from '@testing-library/user-event';
import { dataService } from 'librechat-data-provider';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import Include from '../Include';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return { ...actual, dataService: { ...actual.dataService, getChatArtifacts: jest.fn() } };
});

const count = jest.mocked(dataService.getChatArtifacts);
const onChange = jest.fn();

const draw = (checked = false, isLinked = false) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Include
        conversationId="chat_1"
        targetMessageId="message_9"
        isLinked={isLinked}
        checked={checked}
        onChange={onChange}
      />
    </QueryClientProvider>,
  );

beforeEach(() => jest.clearAllMocks());

it('is off, says how many artifacts it is about and who will see them', async () => {
  count.mockResolvedValue({ shown: 2, allowed: 2 });
  draw();
  const choice = await screen.findByRole('switch', { name: 'Include artifacts (2)' });
  expect(count).toHaveBeenCalledWith('chat_1', 'message_9');
  expect(choice).not.toBeChecked();
  expect(choice).not.toHaveAttribute('aria-describedby');
  expect(screen.getByLabelText(/Everyone who can open this link/)).toBeInTheDocument();
  await userEvent.click(choice);
  expect(onChange).toHaveBeenCalledWith(true);
});

it('says how many stay closed', async () => {
  count.mockResolvedValue({ shown: 3, allowed: 2 });
  draw(true, true);
  const choice = await screen.findByRole('switch', { name: 'Include artifacts (2)' });
  expect(choice).toBeChecked();
  expect(choice).toHaveAccessibleDescription(/^1 stays closed/);
  expect(screen.getByLabelText(/select Update link/)).toBeInTheDocument();
});

it('cannot be turned on when none may be shared', async () => {
  count.mockResolvedValue({ shown: 2, allowed: 0 });
  draw(true);
  const choice = await screen.findByRole('switch', { name: 'Include artifacts (0)' });
  expect(choice).toBeDisabled();
  expect(choice).not.toBeChecked();
  expect(choice).toHaveAccessibleDescription(/^2 stay closed/);
});

it.each([
  ['the chat shows none', () => count.mockResolvedValue({ shown: 0, allowed: 0 })],
  ['they could not be counted', () => count.mockRejectedValue(new Error('down'))],
])('is not there when %s', async (_case, prepare) => {
  prepare();
  const { container } = draw();
  await waitFor(() => expect(count).toHaveBeenCalled());
  await waitFor(() => expect(container).toBeEmptyDOMElement());
});
