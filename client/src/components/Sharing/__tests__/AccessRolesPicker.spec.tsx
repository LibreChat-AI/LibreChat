import React from 'react';
import userEvent from '@testing-library/user-event';
import { OGDialog, OGDialogContent } from '@librechat/client';
import { render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AccessRoleIds, QueryKeys, ResourceType } from 'librechat-data-provider';
import type { TStartupConfig } from 'librechat-data-provider';
import AccessRolesPicker from '../AccessRolesPicker';

jest.mock('~/hooks', () => ({
  useLocalize: jest.requireActual('~/hooks/useLocalize').default,
}));

let mockConfig: Partial<TStartupConfig> = {};
jest.mock('~/data-provider', () => ({ useGetStartupConfig: () => ({ data: mockConfig }) }));

const onRoleChange = jest.fn();

function renderPicker(
  resourceType: ResourceType,
  [selectedRoleId, ...roles]: AccessRoleIds[],
  config: Partial<TStartupConfig> = {},
) {
  mockConfig = config;
  const client = new QueryClient();
  client.setQueryData(
    [QueryKeys.accessRoles, resourceType],
    [selectedRoleId, ...roles].map((accessRoleId) => ({ accessRoleId })),
  );
  render(
    <QueryClientProvider client={client}>
      <OGDialog open onOpenChange={jest.fn()}>
        <OGDialogContent>
          <AccessRolesPicker
            resourceType={resourceType}
            selectedRoleId={selectedRoleId}
            onRoleChange={onRoleChange}
          />
        </OGDialogContent>
      </OGDialog>
    </QueryClientProvider>,
  );
}

describe('AccessRolesPicker', () => {
  it('keeps its menu within the modal focus and pointer scope', async () => {
    renderPicker(ResourceType.AGENT, [AccessRoleIds.AGENT_VIEWER, AccessRoleIds.AGENT_EDITOR]);

    await userEvent.click(
      screen.getByRole('button', { name: 'Can view and use the agent but cannot modify it' }),
    );

    const dialog = screen.getByRole('dialog');
    const menu = within(dialog).getByRole('menu');
    await userEvent.click(within(menu).getByText('Editor'));

    expect(onRoleChange).toHaveBeenCalledWith(AccessRoleIds.AGENT_EDITOR);
  });

  it.each([
    {
      resourceType: ResourceType.EVENT_CONNECTION,
      roles: [
        AccessRoleIds.EVENT_CONNECTION_VIEWER,
        AccessRoleIds.EVENT_CONNECTION_EDITOR,
        AccessRoleIds.EVENT_CONNECTION_OWNER,
      ],
      descriptions: [
        'Can view and use the connection',
        'Can view, use, and edit the connection',
        'Full control over the connection',
      ],
    },
    {
      resourceType: ResourceType.CODE_ENVIRONMENT,
      roles: [
        AccessRoleIds.CODE_ENVIRONMENT_VIEWER,
        AccessRoleIds.CODE_ENVIRONMENT_EDITOR,
        AccessRoleIds.CODE_ENVIRONMENT_OWNER,
      ],
      descriptions: [
        'Can view and run code in the environment',
        'Can view, use, and edit the code environment',
        'Full control over the code environment',
      ],
    },
  ])(
    'shows the built-in roles for $resourceType',
    async ({ resourceType, roles, descriptions }) => {
      renderPicker(resourceType, roles);

      const trigger = screen.getByRole('button', { name: descriptions[0] });
      expect(trigger).toHaveTextContent('Viewer');
      await userEvent.click(trigger);

      const menu = within(screen.getByRole('dialog')).getByRole('menu');
      const [viewer, editor, owner] = within(menu).getAllByRole('menuitem');
      expect(viewer).toHaveAccessibleName(`Viewer ${descriptions[0]}`);
      expect(editor).toHaveAccessibleName(`Editor ${descriptions[1]}`);
      expect(owner).toHaveAccessibleName(`Owner ${descriptions[2]}`);

      await userEvent.click(editor);
      expect(onRoleChange).toHaveBeenCalledWith(roles[1]);
    },
  );

  describe('the role that may leave notes on an artifact', () => {
    const { ARTIFACT_VIEWER, ARTIFACT_COMMENTER, ARTIFACT_EDITOR, ARTIFACT_OWNER } = AccessRoleIds;
    const others = [ARTIFACT_EDITOR, ARTIFACT_OWNER, ARTIFACT_COMMENTER];
    const offered = async (selected: AccessRoleIds, config?: Partial<TStartupConfig>) => {
      renderPicker(ResourceType.ARTIFACT, [selected, ...others], config);
      await userEvent.click(screen.getByRole('button', { name: /artifact/ }));
      return screen.getAllByRole('menuitem').map(({ id }) => id);
    };

    it('stands between those who view and those who edit, where notes can be kept', async () => {
      expect(await offered(ARTIFACT_VIEWER, { exhibitsNotes: true })).toEqual([
        ARTIFACT_VIEWER,
        ARTIFACT_COMMENTER,
        ARTIFACT_EDITOR,
        ARTIFACT_OWNER,
      ]);
    });

    it('is not offered elsewhere', async () => {
      expect(await offered(ARTIFACT_VIEWER)).toEqual([
        ARTIFACT_VIEWER,
        ARTIFACT_EDITOR,
        ARTIFACT_OWNER,
      ]);
    });
  });

  it('is still shown for a person who has the role to leave notes', () => {
    renderPicker(ResourceType.ARTIFACT, [
      AccessRoleIds.ARTIFACT_COMMENTER,
      AccessRoleIds.ARTIFACT_VIEWER,
      AccessRoleIds.ARTIFACT_EDITOR,
    ]);
    expect(
      screen.getByRole('button', { name: 'Can view the artifact and leave notes on it' }),
    ).toHaveTextContent('Commenter');
  });

  it('keeps the fallback for an unrecognized custom role', async () => {
    renderPicker(ResourceType.EVENT_CONNECTION, [
      'custom_role' as AccessRoleIds,
      AccessRoleIds.EVENT_CONNECTION_VIEWER,
    ]);

    const trigger = screen.getByRole('button', { name: 'Unknown' });
    expect(trigger).toHaveTextContent('Unknown');
    await userEvent.click(trigger);
    expect(screen.getByRole('menuitem', { name: 'Unknown Unknown' })).toBeInTheDocument();
  });

  it('states the only role there is instead of offering a menu', () => {
    renderPicker(ResourceType.SLACK_BOT, [AccessRoleIds.SLACK_BOT_MANAGER]);

    expect(screen.getByText('Can manage')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /manage/i })).not.toBeInTheDocument();
  });
});
