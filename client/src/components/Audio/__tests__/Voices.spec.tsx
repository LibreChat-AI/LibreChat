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

    const field = screen.getByRole('status');
    expect(field).toHaveTextContent('com_nav_voice_none');
    expect(screen.queryByTestId('BrowserVoiceDropdown')).not.toBeInTheDocument();

    mockBrowser.mockReturnValue({ voices: [{ value: 'anna', label: 'Anna' }] });
    rerender(
      <RecoilRoot>
        <BrowserVoiceDropdown />
      </RecoilRoot>,
    );
    expect(screen.getByTestId('BrowserVoiceDropdown')).toBeEnabled();
  });

  it('does not say so while the voices are still loading', () => {
    mockExternal.mockReturnValue({ voices: [], voicesQuery: { isLoading: true } });
    show(<ExternalVoiceDropdown />);

    expect(screen.getByRole('status')).toHaveTextContent('com_ui_loading');
  });

  it('offers retry after a failed request instead of reporting an empty list', () => {
    mockExternal.mockReturnValue({ voices: [], voicesQuery: { isError: true } });
    show(<ExternalVoiceDropdown />);

    expect(screen.getByText('com_nav_voice_load_error')).toBeVisible();
    expect(screen.getByRole('button', { name: 'com_ui_retry' })).toBeEnabled();
  });

  it('keeps external voices disabled when speech is off', () => {
    mockExternal.mockReturnValue({ voices: ['Anna'], voicesQuery: { isLoading: false } });
    show(<ExternalVoiceDropdown disabled />);
    expect(screen.getByTestId('ExternalVoiceDropdown')).toBeDisabled();
  });

  it('omits Retry on 403 and keeps loaded voices visible when refresh fails', () => {
    mockExternal.mockReturnValue({
      voices: [],
      voicesQuery: { isError: true, error: { isAxiosError: true, response: { status: 403 } } },
    });
    const { unmount } = show(<ExternalVoiceDropdown />);
    expect(screen.getByRole('alert')).toHaveTextContent('com_nav_voice_load_error');
    expect(screen.queryByRole('button', { name: 'com_ui_retry' })).not.toBeInTheDocument();
    unmount();

    mockExternal.mockReturnValue({
      voices: ['Anna'],
      voicesQuery: { isError: true, data: ['Anna'], refetch: jest.fn() },
    });
    show(<ExternalVoiceDropdown />);
    expect(screen.getByTestId('ExternalVoiceDropdown')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('com_nav_voice_load_error');
    expect(screen.getByRole('button', { name: 'com_ui_retry' })).toBeEnabled();
  });
});
