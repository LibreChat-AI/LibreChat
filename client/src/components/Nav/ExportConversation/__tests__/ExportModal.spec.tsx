import { render, screen } from '@testing-library/react';
import type { TConversation } from 'librechat-data-provider';
import ExportModal from '../ExportModal';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useExportConversation: () => ({ exportConversation: jest.fn() }),
}));

it('names every checkbox after its option, also when the file type cannot hold it', async () => {
  render(
    <ExportModal open onOpenChange={jest.fn()} conversation={{ title: 'Plan' } as TConversation} />,
  );

  /** Markdown holds one branch only. */
  const branches = await screen.findByRole('checkbox', {
    name: 'com_nav_export_all_message_branches',
  });
  expect(branches).toBeDisabled();
  expect(branches).toHaveAccessibleDescription('com_nav_not_supported');

  const options = screen.getByRole('checkbox', { name: 'com_nav_export_include_endpoint_options' });
  expect(options).toBeEnabled();
  expect(options).not.toHaveAccessibleDescription();
});
