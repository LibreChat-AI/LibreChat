import { RecoilRoot, useRecoilValue } from 'recoil';
import userEvent from '@testing-library/user-event';
import LanguageSTTDropdown from '../LanguageSTTDropdown';
import { render, screen } from 'test/layout-test-utils';
import store from '~/store';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

const Stored = () => <output>{JSON.stringify(useRecoilValue(store.languageSTT))}</output>;

const renderField = () =>
  render(
    <RecoilRoot>
      <LanguageSTTDropdown />
      <Stored />
    </RecoilRoot>,
  );

describe('LanguageSTTDropdown', () => {
  beforeEach(() => localStorage.clear());

  it('shows that no language is chosen, and leaves the stored value empty', () => {
    renderField();
    expect(screen.getByTestId('LanguageSTTDropdown')).toHaveTextContent('com_nav_language_auto');
    expect(screen.getByRole('status')).toHaveTextContent('""');
  });

  it('stores an empty value again when a chosen language is taken back', async () => {
    renderField();
    await userEvent.click(screen.getByTestId('LanguageSTTDropdown'));
    await userEvent.click(await screen.findByRole('option', { name: 'German' }));
    expect(screen.getByTestId('LanguageSTTDropdown')).toHaveTextContent('German');
    expect(screen.getByRole('status')).toHaveTextContent('"de-DE"');

    await userEvent.click(screen.getByTestId('LanguageSTTDropdown'));
    await userEvent.click(await screen.findByRole('option', { name: 'com_nav_language_auto' }));
    expect(screen.getByRole('status')).toHaveTextContent('""');
    expect(localStorage.getItem('languageSTT')).toBe('""');
  });
});
