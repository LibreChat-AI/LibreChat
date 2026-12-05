import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { AccessRoleIds, PrincipalType } from 'librechat-data-provider';
import type { TPrincipal } from 'librechat-data-provider';
import SelectedPrincipalsList from '../PeoplePicker/SelectedPrincipalsList';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

jest.mock('../AccessRolesPicker', () => ({
  __esModule: true,
  default: () => <div />,
}));

jest.mock('../PrincipalAvatar', () => ({
  __esModule: true,
  default: () => <div />,
}));

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  TooltipAnchor: ({ render: trigger }: { render: React.ReactNode }) => trigger,
}));

describe('SelectedPrincipalsList', () => {
  it('keys Insights changes by role ID when source IDs are absent', () => {
    const roles: TPrincipal[] = [
      {
        type: PrincipalType.ROLE,
        id: 'role-one',
        name: 'Role One',
        accessRoleId: AccessRoleIds.AGENT_VIEWER,
      },
      {
        type: PrincipalType.ROLE,
        id: 'role-two',
        name: 'Role Two',
        accessRoleId: AccessRoleIds.AGENT_VIEWER,
      },
    ];
    const onInsightsAccessChange = jest.fn();

    render(
      <SelectedPrincipalsList
        principles={roles}
        onRemoveHandler={jest.fn()}
        onInsightsAccessChange={onInsightsAccessChange}
        showInsightsAccess
      />,
    );

    fireEvent.click(screen.getAllByRole('checkbox')[1]);

    expect(onInsightsAccessChange).toHaveBeenCalledTimes(1);
    expect(onInsightsAccessChange).toHaveBeenCalledWith('role-role-two', true);
  });

  it('shows administrator Insights access as checked and read-only', () => {
    const onInsightsAccessChange = jest.fn();
    const admin: TPrincipal = {
      type: PrincipalType.USER,
      id: 'admin-user',
      name: 'Admin User',
      accessRoleId: AccessRoleIds.AGENT_OWNER,
      viewInsights: false,
      isAdmin: true,
    };

    render(
      <SelectedPrincipalsList
        principles={[admin]}
        onRemoveHandler={jest.fn()}
        onInsightsAccessChange={onInsightsAccessChange}
        showInsightsAccess
      />,
    );

    const checkbox = screen.getByRole('checkbox', { name: 'com_ui_view_agent_insights' });
    expect(checkbox).toBeChecked();
    expect(checkbox).toBeDisabled();

    fireEvent.click(checkbox);
    expect(onInsightsAccessChange).not.toHaveBeenCalled();
    expect(
      screen.getByRole('button', { name: 'com_ui_view_agent_insights_admin_description' }),
    ).toBeInTheDocument();
  });

  it('keeps authorized emails visible for duplicate names, falls back blank names, and keeps Entra ID single-line without title attributes', () => {
    const principals: TPrincipal[] = [
      {
        type: PrincipalType.USER,
        id: 'u-sam-1',
        name: 'Sam Lee',
        email: 'sam.lee.one@example.com',
        source: 'local',
        accessRoleId: AccessRoleIds.AGENT_VIEWER,
      },
      {
        type: PrincipalType.USER,
        id: 'u-sam-2',
        name: 'Sam Lee',
        email: 'sam.lee.two@northwind-industries-holdings.example.com',
        source: 'entra',
        accessRoleId: AccessRoleIds.AGENT_EDITOR,
      },
      {
        type: PrincipalType.USER,
        id: 'u-blank',
        name: '   ',
        source: 'local',
        accessRoleId: AccessRoleIds.AGENT_VIEWER,
      },
    ];

    const { container } = render(
      <SelectedPrincipalsList
        principles={principals}
        onRemoveHandler={jest.fn()}
        onRoleChange={jest.fn()}
        onInsightsAccessChange={jest.fn()}
        showInsightsAccess
      />,
    );

    expect(screen.getByText('sam.lee.one@example.com')).toBeInTheDocument();
    expect(
      screen.getByText('sam.lee.two@northwind-industries-holdings.example.com'),
    ).toBeInTheDocument();
    expect(screen.getByText('com_ui_unknown')).toBeInTheDocument();
    expect(screen.getByText('com_ui_azure_ad').parentElement).toHaveClass(
      'shrink-0',
      'whitespace-nowrap',
    );
    expect(container.querySelectorAll('[title]')).toHaveLength(0);
  });
});
