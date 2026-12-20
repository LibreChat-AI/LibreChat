import React from 'react';
import { RecoilRoot } from 'recoil';
import userEvent from '@testing-library/user-event';
import { useForm, FormProvider } from 'react-hook-form';
import { act, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { EToolResources, FileSources, dataService } from 'librechat-data-provider';
import type { AgentForm, ExtendedFile } from '~/common';
import FilesDialog from '../Dialog';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return { ...actual, dataService: { ...actual.dataService } };
});

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, args?: { count?: number }) =>
    args?.count != null ? `${key}:${args.count}` : key,
  useAgentFileConfig: () => ({ endpointFileConfig: { disabled: false } }),
  useLazyEffect: jest.requireActual('~/hooks/Generic/useLazyEffect').useLazyEffect,
}));

jest.mock('~/hooks/Files/useFileHandling', () => ({
  ...jest.requireActual('~/hooks/Files/useFileHandling'),
  useFileHandlingNoChatContext: () => ({ handleFileChange: jest.fn() }),
}));

jest.mock('~/hooks/Files/useSharePointFileHandling', () => ({
  useSharePointFileHandlingNoChatContext: () => ({
    handleSharePointFiles: jest.fn(),
    isProcessing: false,
    downloadProgress: 0,
  }),
}));

jest.mock('~/hooks/Files/useSharePointEnabled', () => ({ __esModule: true, default: () => false }));

jest.mock('~/components/SharePoint', () => ({ SharePointPickerDialog: () => null }));

const file = (file_id: string, filename: string): [string, ExtendedFile] => [
  file_id,
  {
    file_id,
    filename,
    size: 2048,
    progress: 1,
    filepath: `/f/${file_id}`,
    source: FileSources.local,
  },
];
const search = [file('s1', 'filings.pdf'), file('s2', 'sizing.xlsx')];
const context = [file('c1', 'template.docx')];

function Harness({ onRemove, open = true }: { onRemove?: () => void; open?: boolean }) {
  const methods = useForm<AgentForm>();
  const [closed, setClosed] = React.useState(false);
  return (
    <FormProvider {...methods}>
      <FilesDialog
        open={open && !closed}
        agentId="agent_1"
        search={search}
        context={context}
        onClose={() => setClosed(true)}
        onRemove={onRemove}
      />
    </FormProvider>
  );
}

const client = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
let deleteFiles: jest.SpiedFunction<typeof dataService.deleteFiles>;

beforeEach(() => {
  deleteFiles = jest.spyOn(dataService, 'deleteFiles');
  jest.spyOn(dataService, 'getStartupConfig').mockResolvedValue({} as never);
});

describe('FilesDialog', () => {
  it('opens with focus on the dialog and closes on the first Escape', async () => {
    const user = userEvent.setup();
    render(
      <RecoilRoot>
        <QueryClientProvider client={client()}>
          <Harness />
        </QueryClientProvider>
      </RecoilRoot>,
    );

    expect(screen.getByRole('dialog')).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('removes the marked files of both resources from the footer', async () => {
    deleteFiles.mockResolvedValue({ message: 'ok', result: {} } as never);
    const user = userEvent.setup();
    const queryClient = client();
    render(
      <RecoilRoot>
        <QueryClientProvider client={queryClient}>
          <Harness onRemove={jest.fn()} />
        </QueryClientProvider>
      </RecoilRoot>,
    );

    expect(screen.getByRole('button', { name: 'com_ui_tools_remove' })).toBeInTheDocument();
    await user.click(screen.getByRole('checkbox', { name: 'filings.pdf' }));
    await user.click(screen.getByRole('checkbox', { name: 'template.docx' }));
    expect(screen.queryByRole('button', { name: 'com_ui_tools_remove' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'com_agents_files_remove:2' }));

    await waitFor(() => expect(deleteFiles).toHaveBeenCalledTimes(2), { timeout: 3000 });
    const bodies = deleteFiles.mock.calls.map(([body]) => body);
    expect(bodies).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          agent_id: 'agent_1',
          tool_resource: EToolResources.file_search,
          files: [expect.objectContaining({ file_id: 's1' })],
        }),
        expect.objectContaining({
          agent_id: 'agent_1',
          tool_resource: EToolResources.context,
          files: [expect.objectContaining({ file_id: 'c1' })],
        }),
      ]),
    );
  });

  it('shows a file again when the dialog reopens after its deletion failed', async () => {
    deleteFiles.mockRejectedValue(new Error('network'));
    const user = userEvent.setup();
    const queryClient = client();
    const { rerender } = render(
      <RecoilRoot>
        <QueryClientProvider client={queryClient}>
          <Harness />
        </QueryClientProvider>
      </RecoilRoot>,
    );
    /** Past the mount-time resync, as when the user has had the dialog open a moment. */
    await act(() => new Promise((resolve) => setTimeout(resolve, 800)));
    await user.click(screen.getByRole('checkbox', { name: 'filings.pdf' }));
    await user.click(screen.getByRole('button', { name: 'com_agents_files_remove:1' }));
    expect(screen.queryByRole('checkbox', { name: 'filings.pdf' })).not.toBeInTheDocument();
    await waitFor(() => expect(deleteFiles).toHaveBeenCalledTimes(1), { timeout: 3000 });

    rerender(
      <RecoilRoot>
        <QueryClientProvider client={queryClient}>
          <Harness open={false} />
        </QueryClientProvider>
      </RecoilRoot>,
    );
    rerender(
      <RecoilRoot>
        <QueryClientProvider client={queryClient}>
          <Harness />
        </QueryClientProvider>
      </RecoilRoot>,
    );
    expect(screen.getByRole('checkbox', { name: 'filings.pdf' })).toBeInTheDocument();
  });
});
