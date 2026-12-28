import { useForm, FormProvider } from 'react-hook-form';
import { render, screen, waitFor } from '@testing-library/react';
import { OGDialog, OGDialogContent, OGDialogTitle } from '@librechat/client';
import type { TPlugin } from 'librechat-data-provider';
import type { AgentForm } from '~/common';
import ToolSection from '../sections/ToolSection';
import ItemDialog from '../ItemDialog';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useGetAgentsConfig: () => ({ agentsConfig: undefined }),
  useAgentCapabilities: () => ({ backgroundToolsEnabled: false }),
}));
jest.mock('~/components/Secrets/Choices', () => ({
  __esModule: true,
  default: ({ toolKey }: { toolKey: string }) => <div data-testid="choices">{toolKey}</div>,
  useToolSecrets: () => ({ isUsed: false }),
}));
jest.mock('librechat-data-provider/react-query', () => ({
  useUpdateUserPluginsMutation: () => ({ mutate: jest.fn(), isLoading: false }),
}));
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: jest.fn() }),
}));
jest.mock('../ItemDialogBody', () => ({
  __esModule: true,
  default: ({ item }: React.ComponentProps<typeof ToolSection>) => (
    <ToolSection item={item} agentId="agent_1" />
  ),
}));

const library = 'Tool Library';
const plugin = {
  name: 'Weather',
  pluginKey: 'weather',
  authConfig: [
    { authField: 'WEATHER_API_KEY', label: 'Weather API Key', description: 'Where to get it' },
    { authField: 'WEATHER_REGION', label: 'Region', description: '' },
  ],
} as TPlugin;

/** The tool library stays open underneath, holding focus until the tool's dialog takes over. */
function Library({ open }: { open: boolean }) {
  const methods = useForm<AgentForm>();
  return (
    <FormProvider {...methods}>
      <OGDialog open={true}>
        <OGDialogContent>
          <OGDialogTitle>{library}</OGDialogTitle>
          <button type="button">{plugin.name}</button>
          <ItemDialog
            item={
              open
                ? {
                    kind: 'tool',
                    id: 'weather',
                    name: 'Weather',
                    description: '',
                    iconKey: 'tool',
                    plugin,
                  }
                : null
            }
            agentId="a1"
            onClose={jest.fn()}
          />
        </OGDialogContent>
      </OGDialog>
    </FormProvider>
  );
}

it('opens a tool that needs an API key with focus in the key field', async () => {
  const { rerender } = render(<Library open={false} />);
  screen.getByRole('button', { name: 'Weather' }).focus();
  rerender(<Library open={true} />);

  await waitFor(() => expect(screen.getByLabelText('Weather API Key')).toHaveFocus());
});
