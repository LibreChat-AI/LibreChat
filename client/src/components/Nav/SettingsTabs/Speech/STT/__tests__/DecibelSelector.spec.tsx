import { RecoilRoot } from 'recoil';
import { useAtomValue } from 'jotai';
import userEvent from '@testing-library/user-event';
import { render, screen } from 'test/layout-test-utils';
import { decibelValueAtom } from '~/store/speech';
import DecibelSelector from '../DecibelSelector';
import store from '~/store';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

const Stored = () => (
  <output aria-label="Stored value">{String(useAtomValue(decibelValueAtom))}</output>
);

describe('DecibelSelector', () => {
  beforeEach(() => localStorage.clear());

  /* `undefined` is what the number field stored before it read its value correctly. */
  it.each([
    ['-60', '-60'],
    ['undefined', '-45'],
  ])('loads a saved %s as %s', (saved, loaded) => {
    localStorage.setItem('decibelValue', saved);

    render(
      <RecoilRoot>
        <DecibelSelector />
      </RecoilRoot>,
    );

    expect(screen.getByRole('spinbutton')).toHaveValue(loaded);
  });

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

    expect(screen.getByRole('status', { name: 'Stored value' })).toHaveTextContent('-50');
  });
});
