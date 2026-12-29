import { RecoilRoot } from 'recoil';
import { render, screen } from '@testing-library/react';
import { BrowserVoiceDropdown, ExternalVoiceDropdown } from '../Voices';

const mockBrowser = jest.fn();
const mockExternal = jest.fn();

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useTTSBrowser: () => mockBrowser(),
  useTTSExternal: () => mockExternal(),
}));

const show = (row: JSX.Element) => render(<RecoilRoot>{row}</RecoilRoot>);

describe('voice setting', () => {
  it('says there are no voices instead of opening an empty list', () => {
    mockBrowser.mockReturnValue({ voices: [] });
    const { rerender } = show(<BrowserVoiceDropdown />);

    const field = screen.getByTestId('BrowserVoiceDropdown');
    expect(field).toHaveTextContent('com_nav_voice_none');
    expect(field).toBeDisabled();

    mockBrowser.mockReturnValue({ voices: [{ value: 'anna', label: 'Anna' }] });
    rerender(
      <RecoilRoot>
        <BrowserVoiceDropdown />
      </RecoilRoot>,
    );
    expect(screen.getByTestId('BrowserVoiceDropdown')).toBeEnabled();
  });

  it('does not say so while the voices are still loading', () => {
    mockExternal.mockReturnValue({ voices: [], voicesLoading: true });
    show(<ExternalVoiceDropdown />);

    expect(screen.getByTestId('ExternalVoiceDropdown')).toHaveTextContent('com_ui_loading');
  });

  it('keeps external voices disabled when speech is off', () => {
    mockExternal.mockReturnValue({ voices: ['Anna'] });
    show(<ExternalVoiceDropdown disabled />);
    expect(screen.getByTestId('ExternalVoiceDropdown')).toBeDisabled();
  });
});
