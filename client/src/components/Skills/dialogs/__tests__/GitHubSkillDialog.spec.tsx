import { useState, useRef } from 'react';
import { ToastProvider } from '@librechat/client';
import userEvent from '@testing-library/user-event';
import { QueryKeys } from 'librechat-data-provider';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { GitHubSkillChoices, GitHubSkillSource } from 'librechat-data-provider';
import GitHubSkillDialog from '../GitHubSkillDialog';
import { clickDropdown } from 'test/dropdown';

const mockImport = jest.fn();
jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      importGitHubSkill: (input: GitHubSkillSource) => mockImport(input),
    },
  };
});
jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));

function Host() {
  const [open, setOpen] = useState(true);
  const ref = useRef<HTMLButtonElement>(null);
  const location = useLocation();
  return open ? (
    <GitHubSkillDialog triggerRef={ref} onOpenChange={setOpen} />
  ) : (
    <output>{location.search}</output>
  );
}

it('shows a root skill, warns about a failed rollback and opens the selected skill after retry', async () => {
  const client = new QueryClient({ logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() } });
  const user = userEvent.setup();
  const commit = 'a'.repeat(40);
  let discover: (result: GitHubSkillChoices) => void;
  mockImport.mockReturnValueOnce(
    new Promise<GitHubSkillChoices>((resolve) => {
      discover = resolve;
    }),
  );
  mockImport.mockRejectedValueOnce({
    isAxiosError: true,
    response: { status: 429, data: { error: 'github_rate_limited' } },
  });
  mockImport.mockRejectedValueOnce({
    response: {
      data: { error: 'skill_import_rollback_failed', failedFiles: [{ path: 'example.md' }] },
    },
  });
  mockImport.mockImplementation(({ selection }: GitHubSkillSource) => {
    if (selection?.commit !== commit || selection.path !== 'skills/writer') {
      throw new Error('Expected the chosen folder at the listed commit');
    }
    return { _id: 'saved', name: 'writer' };
  });

  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ToastProvider>
          <Host />
        </ToastProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  const install = screen.getByRole('button', { name: 'com_ui_skill_github_install' });
  await user.type(screen.getByLabelText('com_ui_skill_github_source'), 'owner/repo');
  await user.click(install);
  await waitFor(() => expect(install).toBeDisabled());
  discover!({
    commit,
    choices: [
      { name: 'root', path: '' },
      { name: 'writer', path: 'skills/writer' },
    ],
  });
  const picker = await screen.findByRole('combobox');
  expect(picker).toHaveTextContent('root');
  await clickDropdown(picker);
  await user.click(await screen.findByRole('option', { name: /writer/ }));
  await user.click(install);
  expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_skill_github_limited');
  await user.click(install);
  expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_skill_upload_rollback_failed');
  await user.click(install);
  expect(await screen.findByText('?skill=saved')).toBeInTheDocument();
  expect(client.getQueryData([QueryKeys.skill, 'saved'])).toMatchObject({ name: 'writer' });
});
