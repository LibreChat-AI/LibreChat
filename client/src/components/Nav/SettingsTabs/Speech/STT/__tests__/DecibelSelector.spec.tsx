import { RecoilRoot, useRecoilValue } from 'recoil';
import userEvent from '@testing-library/user-event';
import { render, screen } from 'test/layout-test-utils';
import DecibelSelector from '../DecibelSelector';
import store from '~/store';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

const Stored = () => <output>{String(useRecoilValue(store.decibelValue))}</output>;

describe('DecibelSelector', () => {
  beforeEach(() => localStorage.clear());

  it('stores the threshold typed into the number field', async () => {
    render(
      <RecoilRoot initializeState={({ set }) => set(store.speechToText, true)}>
        <DecibelSelector />
        <Stored />
      </RecoilRoot>,
    );
    const field = screen.getByRole('spinbutton');

    await userEvent.tripleClick(field);
    await userEvent.keyboard('-50');

    expect(screen.getByRole('status')).toHaveTextContent('-50');
  });
});
