import React from 'react';
import { AxiosError, AxiosHeaders } from 'axios';
import userEvent from '@testing-library/user-event';
import { dataService } from 'librechat-data-provider';
import { render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TArtifactKind, TArtifactError, TArtifactLink } from 'librechat-data-provider';
import { PublicLinksContext } from '../offer';
import Section from '../Section';
import Alone from '../Alone';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  const replaced = {
    getArtifactLink: jest.fn(),
    getArtifactHidden: jest.fn(),
    saveArtifactLink: jest.fn(),
    withdrawArtifactLink: jest.fn(),
  };
  return { ...actual, dataService: { ...actual.dataService, ...replaced } };
});
let mockMayPublish = true;
const mockShowToast = jest.fn();
jest.mock('~/hooks/Roles/useHasAccess', () => ({
  __esModule: true,
  default: () => mockMayPublish,
}));
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: mockShowToast }),
}));

const read = jest.mocked(dataService.getArtifactLink);
const hidden = jest.mocked(dataService.getArtifactHidden);
const save = jest.mocked(dataService.saveArtifactLink);
const withdraw = jest.mocked(dataService.withdrawArtifactLink);

const LINK_ID = 'Abc_def-0123456789abcdefGHIJKLMN';
const link = (change: Partial<TArtifactLink> = {}): TArtifactLink => ({
  linkId: LINK_ID,
  revision: 1,
  version: 3,
  expiresAt: '2099-01-16T12:00:00.000Z',
  createdAt: '2026-12-17T12:00:00.000Z',
  ...change,
});

const failure = (status: number, error: TArtifactError['error']): AxiosError => {
  const config = { headers: new AxiosHeaders() };
  const response = { status, statusText: '', headers: {}, config, data: { error } };
  return new AxiosError('failed', String(status), config, undefined, response);
};

function show({
  kind = 'html',
  offered = true,
  isLive,
}: { kind?: TArtifactKind; offered?: boolean; isLive?: boolean } = {}) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <PublicLinksContext.Provider value={offered}>
        <Alone artifactId="one" />
        <Section artifactId="one" kind={kind} shown={3} isLive={isLive} />
      </PublicLinksContext.Provider>
    </QueryClientProvider>,
  );
}

const radio = (name: string | RegExp) => screen.getByRole('radio', { name });

beforeEach(() => {
  jest.clearAllMocks();
  mockMayPublish = true;
  read.mockResolvedValue({ link: null });
  save.mockImplementation(async (_id, { version }) => link({ version }));
  withdraw.mockResolvedValue({ withdrawn: true });
});

it('shows nothing and asks nothing where public links are not offered', async () => {
  const { container } = show({ offered: false });
  mockMayPublish = true;
  expect(container).toHaveTextContent(/^Only you have access$/);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(read).not.toHaveBeenCalled();
});

it('shows nothing to a role that may not make links while there is no link', async () => {
  mockMayPublish = false;
  const { container } = show();
  await waitFor(() => expect(container).toHaveTextContent(/^Only you have access$/));
  expect(read).toHaveBeenCalledWith('one');
});

it('lets a sharer whose role may not make links see and withdraw one that exists', async () => {
  mockMayPublish = false;
  read.mockResolvedValue({ link: link() });
  show();
  const address = await screen.findByRole('textbox', { name: 'Public address' });
  expect(address).toHaveValue(`${window.location.origin}/share/artifact/${LINK_ID}`);
  expect(screen.getByText(/may not make or change public links/)).toBeInTheDocument();
  expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument();
  for (const name of ['Make public link', 'Save link', 'Replace address']) {
    expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
  }
  await userEvent.click(screen.getByRole('button', { name: 'Withdraw link' }));
  const asked = screen.getByRole('group', { name: 'Withdraw link' });
  await userEvent.click(within(asked).getByRole('button', { name: 'Withdraw' }));
  await waitFor(() => expect(withdraw).toHaveBeenCalledTimes(1));
  expect(save).not.toHaveBeenCalled();
});

it('says that the source code of a React artifact is not given out', async () => {
  show({ kind: 'react' });
  expect(await screen.findByText(/the finished page, not its source code/)).toBeInTheDocument();
  expect(screen.queryByText(/can see all files/)).not.toBeInTheDocument();
});

it('makes a link for the version on screen unless the newest is chosen', async () => {
  show();
  await userEvent.click(await screen.findByRole('button', { name: 'Make public link' }));
  expect(radio('Version 3')).toHaveAttribute('aria-checked', 'true');
  expect(save).toHaveBeenCalledWith('one', { seen: null, version: 3 });
  const address = await screen.findByRole('textbox', { name: 'Public address' });
  expect(address).toHaveValue(`${window.location.origin}/share/artifact/${LINK_ID}`);
  expect(screen.getByText(/Shows version 3/)).toBeInTheDocument();
  expect(screen.getByText(/can see all files of this version/)).toBeInTheDocument();
  expect(screen.getByText(/keeps its version for up to 2 hours/)).toBeInTheDocument();
  expect(screen.getByText(/withdraw the link or pin it to another version/)).toBeInTheDocument();
});

it('says what following the newest version means before it is chosen', async () => {
  show();
  await userEvent.click(await screen.findByRole('radio', { name: 'Always the newest' }));
  expect(
    screen.getByText(/also one an agent makes, becomes public within 30 seconds/),
  ).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Make public link' }));
  expect(save).toHaveBeenCalledWith('one', { seen: null, version: null });
  expect(await screen.findByText(/Follows the newest version/)).toBeInTheDocument();
});

it('sends the link it saw, and shows the link as it is now after someone else changed it', async () => {
  read.mockResolvedValue({ link: link() });
  save.mockRejectedValue(failure(409, { code: 'link_conflict', link: link({ revision: 2 }) }));
  show();
  await userEvent.click(await screen.findByRole('radio', { name: 'Always the newest' }));
  read.mockResolvedValue({ link: link({ revision: 2, version: null }) });
  await userEvent.click(screen.getByRole('button', { name: 'Save link' }));
  expect(save).toHaveBeenCalledWith('one', {
    seen: { linkId: LINK_ID, revision: 1 },
    version: null,
  });
  expect(await screen.findByRole('alert')).toHaveTextContent('Someone changed this link');
  expect(await screen.findByText(/Follows the newest version/)).toBeInTheDocument();
});

it('names the most days a link may last here', async () => {
  read.mockResolvedValue({ link: link() });
  save.mockRejectedValue(failure(400, { code: 'invalid_end', maxDays: 10 }));
  show();
  await userEvent.click(await screen.findByRole('radio', { name: 'Always the newest' }));
  await userEvent.click(screen.getByRole('button', { name: 'Save link' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('at most 10 days');
});

const endChoices = async () => {
  await userEvent.click(await screen.findByRole('combobox', { name: 'When the link ends' }));
  return screen.getAllByRole('option').map(({ textContent }) => textContent);
};

it.each([
  [
    'without a limit',
    { usual: 30, most: 3650, endless: true },
    ['Default end (30 days)', '7 days', '30 days', '90 days', '365 days', 'No end'],
  ],
  [
    'with a limit',
    { usual: 30, most: 90, endless: false },
    ['Default end (30 days)', '7 days', '30 days', '90 days'],
  ],
  [
    'with a limit between two steps',
    { usual: 60, most: 60, endless: false },
    ['Default end (60 days)', '7 days', '30 days'],
  ],
  [
    'with a limit below the first step',
    { usual: 1, most: 1, endless: false },
    ['Default end (1 day)'],
  ],
  [
    'from a server that does not say',
    undefined,
    ['Default end', '7 days', '30 days', '90 days', '365 days', 'No end'],
  ],
])('offers the ends the server takes %s', async (_case, ends, offered) => {
  read.mockResolvedValue({ link: null, ends });
  show();
  expect(await endChoices()).toEqual(offered);
});

it('keeps the end of a link and names no days for that', async () => {
  read.mockResolvedValue({
    link: link({ expiresAt: null }),
    ends: { usual: 5, most: 5, endless: false },
  });
  show();
  expect(await endChoices()).toEqual(['Keep the end']);
});

it('lets go of a choice that stopped being offered, and keeps saying why it was refused', async () => {
  read.mockResolvedValue({ link: link(), ends: { usual: 30, most: 3650, endless: true } });
  save.mockRejectedValueOnce(failure(400, { code: 'invalid_end', maxDays: 90 }));
  show();
  await endChoices();
  await userEvent.click(screen.getByRole('option', { name: '365 days' }));
  read.mockResolvedValue({ link: link(), ends: { usual: 30, most: 90, endless: false } });
  screen.getByRole('button', { name: 'Save link' }).focus();
  await userEvent.keyboard('{Enter}');
  expect(await screen.findByRole('alert')).toHaveTextContent('at most 90 days');
  const end = screen.getByRole('combobox', { name: 'When the link ends' });
  await waitFor(() => expect(end).toHaveTextContent('Keep the end'));
  expect(screen.getByRole('button', { name: 'Save link' })).toBeDisabled();
  await waitFor(() =>
    expect(screen.getByRole('textbox', { name: 'Public address' })).toHaveFocus(),
  );
});

it('replaces the address', async () => {
  read.mockResolvedValue({ link: link() });
  show();
  await userEvent.click(await screen.findByRole('button', { name: 'Replace address' }));
  expect(save).toHaveBeenCalledWith('one', {
    seen: { linkId: LINK_ID, revision: 1 },
    version: 3,
    replace: true,
  });
});

it('asks before it withdraws the link, and then offers to make one again', async () => {
  read.mockResolvedValue({ link: link() });
  show();
  await userEvent.click(await screen.findByRole('button', { name: 'Withdraw link' }));
  const asked = screen.getByRole('group', { name: 'Withdraw link' });
  expect(asked).toHaveTextContent('stops working within 30 seconds');
  expect(withdraw).not.toHaveBeenCalled();
  await userEvent.click(within(asked).getByRole('button', { name: 'Withdraw' }));
  await waitFor(() => expect(withdraw).toHaveBeenCalledTimes(1));
  expect(await screen.findByRole('button', { name: 'Make public link' })).toBeInTheDocument();
  expect(screen.queryByRole('textbox', { name: 'Public address' })).not.toBeInTheDocument();
});

it('keeps the keyboard focus on a control beside the one used', async () => {
  show();
  const press = async (name: string) => {
    screen.getByRole('button', { name }).focus();
    await userEvent.keyboard('{Enter}');
  };
  await screen.findByRole('button', { name: 'Make public link' });
  await press('Make public link');
  const address = await screen.findByRole('textbox', { name: 'Public address' });
  await waitFor(() => expect(address).toHaveFocus());

  await press('Replace address');
  await waitFor(() => expect(address).toHaveFocus());
  expect(mockShowToast).toHaveBeenCalledWith({
    status: 'success',
    message: 'The link has a new address.',
  });

  await press('Withdraw link');
  expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
  await press('Cancel');
  expect(screen.getByRole('button', { name: 'Withdraw link' })).toHaveFocus();

  await press('Withdraw link');
  await press('Withdraw');
  const make = await screen.findByRole('button', { name: 'Make public link' });
  await waitFor(() => expect(make).toHaveFocus());
});

it('says when too many links were changed', async () => {
  save.mockRejectedValue(failure(429, { code: 'too_many_links' }));
  show();
  await userEvent.click(await screen.findByRole('button', { name: 'Make public link' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Try again in a minute');
});

describe('for a page that shows other artifacts', () => {
  beforeEach(() => {
    read.mockResolvedValue({ link: null, hasEmbeds: true });
    hidden.mockResolvedValue({
      places: [
        { name: 'costs', title: 'Costs\u202E', reason: 'no_link' },
        { name: 'wages', reason: 'not_shared' },
        { name: 'sales', title: 'Sales', reason: 'other_version' },
      ],
    });
  });
  const items = async () =>
    (await screen.findAllByRole('listitem')).map(({ textContent }) => textContent);

  it('names what visitors will not see, before and after there is a link', async () => {
    show();
    const lines = [
      'CostsU+202E: has no public link',
      'wages: you cannot make it public',
      'Sales: its public link shows another version',
    ];
    expect(await items()).toEqual(lines);
    expect(save).not.toHaveBeenCalled();
    expect(hidden.mock.calls).toEqual([['one', 3]]);
    await userEvent.click(radio('Always the newest'));
    await waitFor(() => expect(hidden).toHaveBeenLastCalledWith('one', 'live'));
    await userEvent.click(screen.getByRole('button', { name: 'Make public link' }));
    await screen.findByRole('textbox', { name: 'Public address' });
    expect(await items()).toEqual(lines);
  });

  it('says so when it cannot tell, and nothing when visitors see everything', async () => {
    hidden.mockRejectedValueOnce(failure(500, { code: 'server_error' }));
    const { unmount } = show();
    expect(await screen.findByRole('alert')).toHaveTextContent(
      /^Couldn't load which embedded artifacts stay hidden/,
    );
    expect(screen.getByRole('button', { name: 'Make public link' })).toBeEnabled();
    unmount();
    hidden.mockResolvedValue({ places: [] });
    show();
    await screen.findByRole('button', { name: 'Make public link' });
    await waitFor(() => expect(hidden).toHaveBeenCalledTimes(2));
    expect(screen.queryByText(/With your link, visitors will not see/)).not.toBeInTheDocument();
  });

  it('asks nothing where pages can show no others', async () => {
    read.mockResolvedValue({ link: null });
    show();
    await screen.findByRole('button', { name: 'Make public link' });
    expect(hidden).not.toHaveBeenCalled();
  });
});

describe('who has access while no person or group is added', () => {
  it('is only the viewer until there is a public link, and again once it is withdrawn', async () => {
    const user = userEvent.setup();
    show();
    expect(screen.queryByText('Only you have access')).not.toBeInTheDocument();
    expect(await screen.findByText('Only you have access')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Make public link' }));
    expect(await screen.findByText(/Anyone with the public link can view it/)).toBeInTheDocument();
    expect(screen.queryByText('Only you have access')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Withdraw link' }));
    await user.click(screen.getByRole('button', { name: 'Withdraw' }));
    expect(await screen.findByText('Only you have access')).toBeInTheDocument();
  });

  it('is only the viewer while the link opens nothing, until they save it again', async () => {
    read.mockResolvedValue({ link: link({ isBlocked: true }) });
    show();
    expect(await screen.findByText('Only you have access')).toBeInTheDocument();
    expect(screen.getByText(/does not work right now.* save it again/)).toBeInTheDocument();
    expect(screen.queryByText(/can view one version/)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Save link' }));
    expect(save).toHaveBeenCalledWith('one', {
      seen: { linkId: LINK_ID, revision: 1 },
      version: 3,
    });
    expect(await screen.findByText(/can view one version/)).toBeInTheDocument();
    expect(screen.queryByText(/does not work right now/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save link' })).toBeDisabled();
  });

  it('needs a new end for a link that has ended, also when saving would make it theirs', async () => {
    const user = userEvent.setup();
    const ended = { expiresAt: '2026-01-02T12:00:00.000Z', isBlocked: true as const };
    read.mockResolvedValue({ link: link(ended) });
    show();
    expect(await screen.findByText(/has ended and does not work.* new end/)).toBeInTheDocument();
    expect(screen.queryByText(/the person who made it|Ends on/)).not.toBeInTheDocument();
    await user.click(radio('Always the newest'));
    expect(screen.getByRole('button', { name: 'Save link' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Replace address' })).toBeDisabled();
    await user.click(screen.getByRole('combobox', { name: 'When the link ends' }));
    await user.click(await screen.findByRole('option', { name: '30 days' }));
    await user.click(screen.getByRole('button', { name: 'Save link' }));
    expect(save).toHaveBeenCalledWith('one', {
      seen: { linkId: LINK_ID, revision: 1 },
      version: null,
      days: 30,
    });
    expect(await screen.findByText(/can view one version/)).toBeInTheDocument();
  });

  it('offers only to withdraw such a link where the role may not make links', async () => {
    mockMayPublish = false;
    read.mockResolvedValue({ link: link({ isBlocked: true }) });
    show();
    expect(await screen.findByText(/does not work right now.* Withdraw it\.$/)).toBeInTheDocument();
    expect(screen.queryByText(/save it again/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save link' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Withdraw link' })).toBeInTheDocument();
  });

  it('is not said to be only the viewer when the link could not be loaded', async () => {
    read.mockRejectedValue(new Error('down'));
    show();
    expect(await screen.findByText('No people or groups are added.')).toBeInTheDocument();
    expect(screen.queryByText('Only you have access')).not.toBeInTheDocument();
  });
});

it('says for a page with live data that visitors do not get it', async () => {
  const { unmount } = show({ isLive: true });
  expect(await screen.findByText(/Visitors do not get its live data/)).toBeInTheDocument();
  unmount();
  show();
  await screen.findByRole('button', { name: 'Make public link' });
  expect(screen.queryByText(/live data/)).not.toBeInTheDocument();
});
