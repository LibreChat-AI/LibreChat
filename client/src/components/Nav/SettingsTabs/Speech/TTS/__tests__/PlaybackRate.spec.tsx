import { RecoilRoot, useRecoilValue } from 'recoil';
import userEvent from '@testing-library/user-event';
import { render, screen } from 'test/layout-test-utils';
import PlaybackRate from '../PlaybackRate';
import store from '~/store';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

const Stored = () => (
  <output aria-label="Stored value">{String(useRecoilValue(store.playbackRate))}</output>
);

describe('PlaybackRate', () => {
  beforeEach(() => localStorage.clear());

  it('stores the typed rate and keeps it when the field is cleared', async () => {
    render(
      <RecoilRoot>
        <PlaybackRate />
        <Stored />
      </RecoilRoot>,
    );
    const field = screen.getByRole('spinbutton');

    await userEvent.tripleClick(field);
    await userEvent.keyboard('1.5');

    expect(screen.getByRole('status', { name: 'Stored value' })).toHaveTextContent('1.5');

    await userEvent.clear(field);

    expect(screen.getByRole('status', { name: 'Stored value' })).toHaveTextContent('1.5');
  });
});
