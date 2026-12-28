import { createRef } from 'react';
import { dataService, PermissionBits } from 'librechat-data-provider';
import { act, render, screen, fireEvent } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { EventSources } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import Webhooks from '../Webhooks';

jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  dataService: {
    ...jest.requireActual('librechat-data-provider').dataService,
    getAgentEventSources: jest.fn(),
    getAgentEventConnectionUsage: jest.fn(),
    rotateAgentEventSource: jest.fn(),
    createAgentEventSource: jest.fn(),
  },
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useCopyToClipboard: () => jest.fn(),
}));
jest.mock('~/components/Sharing', () => ({
  GenericGrantAccessDialog: ({ children }: { children: ReactNode }) => children,
}));

const sources = {
  configured: true,
  sources: [{ id: 's1', name: 'Deploy events', url: 'https://x.test/hook/s1', status: 'active' }],
} as unknown as EventSources;

describe('Webhooks', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.mocked(dataService.getAgentEventSources).mockResolvedValue(sources);
    jest.mocked(dataService.rotateAgentEventSource).mockReturnValue(new Promise(() => {}));
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('reads the endpoints again when Retry follows a failed read', async () => {
    jest.mocked(dataService.getAgentEventSources).mockRejectedValueOnce(new Error('down'));
    const quiet = { log: () => {}, warn: () => {}, error: () => {} };
    render(
      <QueryClientProvider client={new QueryClient({ logger: quiet })}>
        <Webhooks
          open
          access={{ read: true, manage: true, use: true }}
          onOpenChange={() => {}}
          triggerRef={createRef()}
        />
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'com_ui_retry' }));
    expect(await screen.findByRole('button', { name: 'Deploy events' })).toBeInTheDocument();
  });

  it('labels Share in the endpoint dialog, which has no row to reveal it', async () => {
    const access = { resourceId: 'r1', permissions: PermissionBits.SHARE };
    jest.mocked(dataService.getAgentEventSources).mockResolvedValue({
      ...sources,
      sources: [{ ...sources.sources[0], access }],
    } as EventSources);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <Webhooks
          open
          access={{ read: true, manage: true, use: true }}
          onOpenChange={() => {}}
          triggerRef={createRef()}
        />
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Deploy events' }));
    expect(
      await screen.findByRole('button', { name: 'com_ui_events_connection_share' }),
    ).toHaveTextContent('com_ui_share');
  });

  it('returns focus to the row that opened an endpoint when it closes', async () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <Webhooks
          open
          access={{ read: true, manage: true, use: true }}
          onOpenChange={() => {}}
          triggerRef={createRef()}
        />
      </QueryClientProvider>,
    );
    const row = await screen.findByRole('button', { name: 'Deploy events' });
    fireEvent.click(row);
    await screen.findByRole('button', { name: 'com_ui_rotate' });
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    await act(async () => {
      jest.advanceTimersByTime(10);
    });
    expect(row).toHaveFocus();
  });

  it('keeps Rotate locked while a rotation started before closing is in flight, then frees it', async () => {
    let answer: (value: unknown) => void = () => {};
    jest
      .mocked(dataService.rotateAgentEventSource)
      .mockReturnValue(new Promise((resolve) => (answer = resolve)) as never);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <Webhooks
          open
          access={{ read: true, manage: true, use: true }}
          onOpenChange={() => {}}
          triggerRef={createRef()}
        />
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Deploy events' }));
    fireEvent.click(await screen.findByRole('button', { name: 'com_ui_rotate' }));
    /** React Query delivers the pending state on its next tick. */
    await act(async () => {
      jest.advanceTimersByTime(10);
    });
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    await act(async () => {
      jest.advanceTimersByTime(1000);
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Deploy events' }));
    expect(await screen.findByRole('button', { name: 'com_ui_rotate' })).toBeDisabled();

    await act(async () => {
      answer({ source: sources.sources[0], secret: 'whsec_new' });
    });
    expect(await screen.findByDisplayValue('whsec_new')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'com_ui_rotate' })).toBeEnabled();
  });

  it.each(['lands', 'fails'])(
    'keeps a new draft as it is when an earlier creation %s',
    async (end) => {
      let settle: { resolve: (value: unknown) => void; reject: (error: Error) => void } | undefined;
      jest
        .mocked(dataService.createAgentEventSource)
        .mockReturnValue(new Promise((resolve, reject) => (settle = { resolve, reject })) as never);
      render(
        <QueryClientProvider client={new QueryClient()}>
          <Webhooks
            open
            access={{ read: true, manage: true, use: true }}
            onOpenChange={() => {}}
            triggerRef={createRef()}
          />
        </QueryClientProvider>,
      );
      const add = await screen.findByRole('button', { name: 'com_ui_integrations_add_webhook' });
      fireEvent.click(add);
      fireEvent.change(await screen.findByLabelText('com_ui_name'), {
        target: { value: 'CI alerts' },
      });
      fireEvent.click(screen.getByRole('button', { name: 'com_ui_add' }));
      await act(async () => {
        jest.advanceTimersByTime(10);
      });
      fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
      fireEvent.click(add);
      expect(await screen.findByLabelText('com_ui_name')).toHaveValue('');
      fireEvent.change(screen.getByLabelText('com_ui_name'), {
        target: { value: 'Builds' },
      });
      const made = { id: 's2', name: 'CI alerts', url: 'https://x.test/hook/s2', status: 'active' };
      await act(async () => {
        if (end === 'lands') settle?.resolve({ source: made, secret: 'whsec_made' });
        else settle?.reject(new Error('down'));
      });
      await act(async () => {
        jest.advanceTimersByTime(10);
      });
      expect(screen.getByLabelText('com_ui_name')).toHaveValue('Builds');
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    },
  );

  it('keeps a webhook created while its dialog closed, with its secret shown once', async () => {
    let answer: (value: unknown) => void = () => {};
    jest
      .mocked(dataService.createAgentEventSource)
      .mockReturnValue(new Promise((resolve) => (answer = resolve)) as never);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <Webhooks
          open
          access={{ read: true, manage: true, use: true }}
          onOpenChange={() => {}}
          triggerRef={createRef()}
        />
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'com_ui_integrations_add_webhook' }));
    fireEvent.change(await screen.findByLabelText('com_ui_name'), {
      target: { value: 'CI alerts' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_add' }));
    await act(async () => {
      jest.advanceTimersByTime(10);
    });
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });

    const made = { id: 's2', name: 'CI alerts', url: 'https://x.test/hook/s2', status: 'active' };
    jest
      .mocked(dataService.getAgentEventSources)
      .mockResolvedValue({ ...sources, sources: [...sources.sources, made] } as EventSources);
    /** Another endpoint opened meanwhile stays the one shown when the creation lands. */
    fireEvent.click(await screen.findByRole('button', { name: 'Deploy events' }));
    await act(async () => {
      answer({ source: made, secret: 'whsec_made' });
    });
    await act(async () => {
      jest.advanceTimersByTime(10);
    });
    expect(screen.getByRole('dialog', { name: 'Deploy events' })).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });

    /** Adding another webhook first does not cost the unseen secret of the earlier one. */
    const other = { id: 's3', name: 'Builds', url: 'https://x.test/hook/s3', status: 'active' };
    jest
      .mocked(dataService.createAgentEventSource)
      .mockResolvedValue({ source: other, secret: 'whsec_other' } as never);
    jest.mocked(dataService.getAgentEventSources).mockResolvedValue({
      ...sources,
      sources: [...sources.sources, made, other],
    } as EventSources);
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_integrations_add_webhook' }));
    fireEvent.change(await screen.findByLabelText('com_ui_name'), { target: { value: 'Builds' } });
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_add' }));
    expect(await screen.findByDisplayValue('whsec_other')).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });

    fireEvent.click(await screen.findByRole('button', { name: 'CI alerts' }));
    expect(await screen.findByDisplayValue('whsec_made')).toBeInTheDocument();

    /** Rotating right away shows the new secret in its place. */
    jest
      .mocked(dataService.rotateAgentEventSource)
      .mockResolvedValue({ source: made, secret: 'whsec_rotated' } as never);
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_rotate' }));
    await act(async () => {
      jest.advanceTimersByTime(10);
    });
    expect(await screen.findByDisplayValue('whsec_rotated')).toBeInTheDocument();
    expect(screen.queryByDisplayValue('whsec_made')).not.toBeInTheDocument();
  });

  it('returns focus to Delete when its confirmation is dismissed', async () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <Webhooks
          open
          access={{ read: true, manage: true, use: true }}
          onOpenChange={() => {}}
          triggerRef={createRef()}
        />
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Deploy events' }));
    const remove = await screen.findByRole('button', { name: 'com_ui_delete' });
    fireEvent.click(remove);
    await screen.findByRole('alertdialog');
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    await act(async () => {
      jest.advanceTimersByTime(10);
    });
    expect(remove).toHaveFocus();
  });

  it('drops a created webhook secret from the mutation cache once its endpoint closes', async () => {
    const client = new QueryClient();
    jest.mocked(dataService.createAgentEventSource).mockResolvedValue({
      source: { id: 's2', name: 'CI', url: 'https://x.test/hook/s2', status: 'active' },
      secret: 'whsec_made',
    } as never);
    render(
      <QueryClientProvider client={client}>
        <Webhooks
          open
          access={{ read: true, manage: true, use: true }}
          onOpenChange={() => {}}
          triggerRef={createRef()}
        />
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'com_ui_integrations_add_webhook' }));
    fireEvent.change(await screen.findByLabelText('com_ui_name'), { target: { value: 'CI' } });
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_add' }));
    expect(await screen.findByDisplayValue('whsec_made')).toBeInTheDocument();
    expect(screen.getByDisplayValue('https://x.test/hook/s2')).toHaveFocus();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    await act(async () => {
      jest.advanceTimersByTime(10);
    });
    const held = client
      .getMutationCache()
      .getAll()
      .some((mutation) => JSON.stringify(mutation.state.data ?? null).includes('whsec_made'));
    expect(held).toBe(false);
  });
});
