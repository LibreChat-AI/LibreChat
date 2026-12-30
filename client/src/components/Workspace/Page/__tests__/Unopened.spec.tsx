import userEvent from '@testing-library/user-event';
import { dataService } from 'librechat-data-provider';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TSkill } from 'librechat-data-provider';
import { LoadError, NotFound, useUnopened, useRestFocus, RETRY_ID, CLOSE_ID } from '../Unopened';
import { useGetSkillQuery } from '~/data-provider/Skills/queries';
import en from '~/locales/en/translation.json';

jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return { ...actual, dataService: { ...actual.dataService, getSkill: jest.fn() } };
});

const failure = (status: number) =>
  Object.assign(new Error('failed'), { isAxiosError: true, response: { status } });

/** An item the way a dialog asks for it, with the dialog's Close beside the notice. */
function Item() {
  const query = useGetSkillQuery('abc');
  const unopened = useUnopened(query, 'abc');
  const target = unopened.failed ? RETRY_ID : CLOSE_ID;
  useRestFocus(unopened.settled ? target : undefined, !unopened.retry.busy);
  return (
    <>
      {unopened.settled && unopened.failed && (
        <LoadError message="load error" retry={unopened.retry} />
      )}
      {unopened.settled && !unopened.failed && <NotFound />}
      <button type="button" id={CLOSE_ID} aria-label="close" />
    </>
  );
}

const client = () => new QueryClient({ logger: { log() {}, warn() {}, error() {} } });
const mount = (queries: QueryClient) =>
  render(
    <QueryClientProvider client={queries}>
      <Item />
    </QueryClientProvider>,
  );

describe('an item that cannot be opened', () => {
  const get = jest.mocked(dataService.getSkill);

  beforeEach(() => get.mockReset());

  it.each([400, 403, 404])(
    'says it is unavailable after a %s, with no Retry and focus on Close',
    async (status) => {
      get.mockRejectedValue(failure(status));
      mount(client());
      expect(await screen.findByText('com_ui_unavailable_description')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'com_ui_retry' })).not.toBeInTheDocument();
      await waitFor(() => expect(screen.getByRole('button', { name: 'close' })).toHaveFocus());
    },
  );

  it('offers Retry after a server failure, holds it while asking, and keeps the notice', async () => {
    get.mockRejectedValueOnce(failure(500)).mockReturnValue(new Promise(() => {}));
    mount(client());
    const retry = await screen.findByRole('button', { name: 'com_ui_retry' });
    await waitFor(() => expect(retry).toHaveFocus());

    await userEvent.click(retry);

    const retrying = screen.getByRole('button', { name: en.com_agents_error_retrying });
    expect(screen.getByText('load error')).toBeInTheDocument();
    expect(retrying).toBe(retry);
    expect(retrying).toHaveAttribute('aria-busy', 'true');
    expect(retrying).toHaveAttribute('aria-disabled', 'true');
    expect(retrying).toHaveFocus();

    get.mockClear();
    await userEvent.click(retrying);
    expect(get).not.toHaveBeenCalled();
  });

  it('asks again when it is opened after a refusal, so restored access shows', async () => {
    get.mockRejectedValueOnce(failure(404)).mockResolvedValue({ _id: 'abc' } as TSkill);
    const queries = client();
    const first = mount(queries);
    await screen.findByText('com_ui_unavailable_description');
    first.unmount();

    mount(queries);

    await waitFor(() =>
      expect(screen.queryByText('com_ui_unavailable_description')).not.toBeInTheDocument(),
    );
  });
});
