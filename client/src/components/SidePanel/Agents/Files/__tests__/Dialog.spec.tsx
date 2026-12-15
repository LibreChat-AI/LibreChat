import React from 'react';
import userEvent from '@testing-library/user-event';
import { render, screen } from '@testing-library/react';
import { useForm, FormProvider } from 'react-hook-form';
import { EToolResources } from 'librechat-data-provider';
import type { AgentForm, ExtendedFile } from '~/common';
import FilesDialog from '../Dialog';

const mockDeletes: Record<string, jest.Mock> = {
  [EToolResources.file_search]: jest.fn(),
  [EToolResources.context]: jest.fn(),
};

jest.mock('~/Providers/FilesHostContext', () => ({
  useDeleteFile: ({ tool_resource }: { tool_resource: string }) => mockDeletes[tool_resource],
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, args?: { count?: number }) =>
    args?.count != null ? `${key}:${args.count}` : key,
  useAgentFileConfig: () => ({ endpointFileConfig: { disabled: false } }),
  useLazyEffect: () => {},
}));

jest.mock('~/hooks/Files/useFileHandling', () => ({
  useFileHandlingNoChatContext: () => ({ handleFileChange: jest.fn() }),
}));

jest.mock('~/hooks/Files/useSharePointFileHandling', () => ({
  useSharePointFileHandlingNoChatContext: () => ({
    handleSharePointFiles: jest.fn(),
    isProcessing: false,
    downloadProgress: 0,
  }),
}));

jest.mock('~/data-provider', () => ({
  ...jest.requireActual('~/data-provider'),
  useGetStartupConfig: () => ({ data: {} }),
}));

jest.mock('~/components/SharePoint', () => ({ SharePointPickerDialog: () => null }));

const file = (file_id: string, filename: string): [string, ExtendedFile] => [
  file_id,
  { file_id, filename, size: 2048, progress: 1 },
];

function Harness({ onRemove, open = true }: { onRemove?: () => void; open?: boolean }) {
  const methods = useForm<AgentForm>();
  return (
    <FormProvider {...methods}>
      <FilesDialog
        open={open}
        agentId="agent_1"
        search={[file('s1', 'filings.pdf'), file('s2', 'sizing.xlsx')]}
        context={[file('c1', 'template.docx')]}
        onClose={jest.fn()}
        onRemove={onRemove}
      />
    </FormProvider>
  );
}

describe('FilesDialog', () => {
  beforeEach(() => Object.values(mockDeletes).forEach((mock) => mock.mockClear()));

  it('removes the marked files of both resources from the footer', async () => {
    const user = userEvent.setup();
    render(<Harness onRemove={jest.fn()} />);

    expect(screen.getByRole('button', { name: 'com_ui_tools_remove' })).toBeInTheDocument();
    await user.click(screen.getByRole('checkbox', { name: 'filings.pdf' }));
    await user.click(screen.getByRole('checkbox', { name: 'template.docx' }));
    expect(screen.queryByRole('button', { name: 'com_ui_tools_remove' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'com_agents_files_remove:2' }));

    expect(mockDeletes[EToolResources.file_search]).toHaveBeenCalledTimes(1);
    expect(mockDeletes[EToolResources.file_search].mock.calls[0][0].file.file_id).toBe('s1');
    expect(mockDeletes[EToolResources.context]).toHaveBeenCalledTimes(1);
    expect(mockDeletes[EToolResources.context].mock.calls[0][0].file.file_id).toBe('c1');
  });

  it('shows a file again when the dialog reopens after its deletion failed', async () => {
    const user = userEvent.setup();
    /** A failed delete has already dropped the file from the dialog's list. */
    mockDeletes[EToolResources.file_search].mockImplementation(({ file, setFiles }) =>
      setFiles((current: Map<string, ExtendedFile>) => {
        const next = new Map(current);
        next.delete(file.file_id);
        return next;
      }),
    );
    const { rerender } = render(<Harness />);
    await user.click(screen.getByRole('checkbox', { name: 'filings.pdf' }));
    await user.click(screen.getByRole('button', { name: 'com_agents_files_remove:1' }));
    expect(screen.queryByRole('checkbox', { name: 'filings.pdf' })).not.toBeInTheDocument();

    rerender(<Harness open={false} />);
    rerender(<Harness />);
    expect(screen.getByRole('checkbox', { name: 'filings.pdf' })).toBeInTheDocument();
  });
});
