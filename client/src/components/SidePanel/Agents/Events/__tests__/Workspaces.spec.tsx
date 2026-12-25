import userEvent from '@testing-library/user-event';
import { render, screen } from '@testing-library/react';
import type { TConversation } from 'librechat-data-provider';
import Workspaces from '../Workspaces';

jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));
jest.mock('~/components/Chat/Input/CodeWorkspaceMenu', () => () => null);
jest.mock('~/hooks/Agents/useCodeWorkspace', () => (draft: TConversation | null) => ({
  required: true,
  visible: true,
  mode: 'attached',
  selections: draft?.codeWorkspaces ?? [{ environmentId: 'byom', workspaceId: 'librechat' }],
  environments: [
    {
      environment: {
        id: 'byom',
        configSchema: { workspaces: { allowAdditionalWorkspaces: true } },
      },
      state: 'ready',
      workspaces: [{ id: 'librechat' }, { id: 'agents', name: 'ClickHouse/Agents' }],
    },
  ],
}));

it('applies the primary and additional workspaces together only after confirmation', async () => {
  const apply = jest.fn();
  render(<Workspaces agentId="agent_lia" selections={null} onApply={apply} onCancel={jest.fn()} />);
  await userEvent.click(screen.getByRole('checkbox', { name: 'ClickHouse/Agents' }));
  expect(apply).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole('button', { name: 'com_ui_events_workspaces_apply' }));
  expect(apply).toHaveBeenCalledWith([
    { environmentId: 'byom', workspaceId: 'librechat', additionalWorkspaceIds: ['agents'] },
  ]);
});
