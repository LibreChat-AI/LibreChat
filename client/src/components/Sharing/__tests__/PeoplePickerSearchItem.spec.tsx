import { render, screen } from '@testing-library/react';
import { PrincipalType } from 'librechat-data-provider';
import type { TPrincipal } from 'librechat-data-provider';
import PeoplePickerSearchItem from '../PeoplePicker/PeoplePickerSearchItem';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

jest.mock('../PrincipalAvatar', () => ({
  __esModule: true,
  default: () => <div />,
}));

describe('PeoplePickerSearchItem', () => {
  it('normalizes blank names/emails and keeps email direction LTR without title attributes', () => {
    const principal: TPrincipal = {
      type: PrincipalType.USER,
      id: 'u-1',
      name: '   ',
      email: 'sam.lee.one@example.com',
      source: 'local',
    };

    const { container } = render(<PeoplePickerSearchItem principal={principal} />);

    expect(screen.getByText('com_ui_unknown')).toHaveAttribute('dir', 'auto');
    expect(screen.getByText('sam.lee.one@example.com')).toHaveAttribute('dir', 'ltr');
    expect(container.querySelectorAll('[title]')).toHaveLength(0);
  });

  it('falls back to principal type and source when email is blank', () => {
    const principal: TPrincipal = {
      type: PrincipalType.GROUP,
      id: 'g-1',
      name: 'Platform Engineering',
      email: '   ',
      source: 'entra',
    };

    render(<PeoplePickerSearchItem principal={principal} />);

    expect(screen.getByText('Platform Engineering')).toBeInTheDocument();
    expect(screen.getByText('group (entra)')).toBeInTheDocument();
  });
});
