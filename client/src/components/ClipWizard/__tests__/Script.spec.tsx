import { Provider, createStore } from 'jotai';
import { MemoryRouter } from 'react-router-dom';
import { fireEvent, render, screen } from '@testing-library/react';
import {
  clipWizardModeAtom,
  clipWizardScriptAtom,
  clipWizardScriptResultAtom,
  clipWizardSettingsConfirmedAtom,
} from '~/store/clipWizard';
import { wizardConfig as config } from 'test/clipwizard';
import Topic, { estimateSpokenSec } from '../Topic';

jest.mock('@librechat/client', () =>
  jest.requireActual<typeof import('test/clipwizard')>('test/clipwizard').withNativeDropdown(),
);
const mockDraft = jest.fn();
jest.mock('~/data-provider', () => ({
  useDraftClipWizardMutation: (hook: unknown) => ({
    mutate: (vars: unknown) => mockDraft(vars, hook),
    isLoading: false,
  }),
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key} ${JSON.stringify(values)}` : key,
}));

const SCRIPT = 'متن نریشن اول. '.repeat(40);

function mount() {
  const store = createStore();
  store.set(clipWizardSettingsConfirmedAtom, true);
  render(
    <Provider store={store}>
      <MemoryRouter>
        <Topic config={config} />
      </MemoryRouter>
    </Provider>,
  );
  return store;
}

const write = () =>
  fireEvent.click(screen.getByRole('button', { name: 'com_clipwizard_draft_write' }));

describe('ClipWizard script mode', () => {
  beforeEach(() => mockDraft.mockReset());

  it('switches to «my text», shows the counter and sends mode script', () => {
    mockDraft.mockImplementation(() => undefined);
    const store = mount();
    fireEvent.click(screen.getByRole('tab', { name: 'com_clipwizard_mode_script' }));
    expect(store.get(clipWizardModeAtom)).toBe('script');
    const box = screen.getByTestId('clipwizard-script');
    expect(box).toHaveAttribute('maxlength', '12000');
    fireEvent.change(box, { target: { value: SCRIPT } });
    expect(store.get(clipWizardScriptAtom)).toBe(SCRIPT);
    expect(screen.getByTestId('clipwizard-script-counter').textContent).toContain(
      `"0":${SCRIPT.length},"1":12000,"2":${estimateSpokenSec(SCRIPT)}`,
    );
    write();
    expect(mockDraft.mock.calls[0][0]).toMatchObject({ topic: SCRIPT.trim(), mode: 'script' });
    expect(mockDraft.mock.calls[0][0].part).toBeUndefined();
  });

  it('offers the parts when the script is over the limit and makes the chosen one', () => {
    mockDraft.mockImplementationOnce((_vars, options) =>
      options.onError({
        response: {
          data: {
            error: { code: 'script_too_long' },
            script: { estimatedSec: 260, maxDurationSec: 90, parts: 4 },
          },
        },
      }),
    );
    mockDraft.mockImplementation(() => undefined);
    mount();
    fireEvent.click(screen.getByRole('tab', { name: 'com_clipwizard_mode_script' }));
    fireEvent.change(screen.getByTestId('clipwizard-script'), { target: { value: SCRIPT } });
    write();
    expect(screen.getByTestId('clipwizard-script-long')).toBeInTheDocument();
    expect(screen.queryByTestId('clipwizard-error')).toBeNull();
    expect(screen.getAllByRole('button', { name: /com_clipwizard_script_long_part/ })).toHaveLength(
      4,
    );
    fireEvent.click(screen.getByRole('button', { name: /com_clipwizard_script_long_part.*"0":2/ }));
    expect(mockDraft.mock.calls[1][0]).toMatchObject({ mode: 'script', part: 2 });
    expect(screen.queryByTestId('clipwizard-script-long')).toBeNull();
  });

  it('never cuts a long topic: it asks to use the text as «my text» and sends nothing', () => {
    mockDraft.mockImplementation(() => undefined);
    const store = mount();
    const long = 'متن بلند. '.repeat(300);
    fireEvent.change(screen.getByRole('textbox', { name: /com_clipwizard_topic_label/ }), {
      target: { value: long },
    });
    expect(screen.getByTestId('clipwizard-topic-long')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'com_clipwizard_draft_write' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'com_clipwizard_topic_long_use' }));
    expect(store.get(clipWizardModeAtom)).toBe('script');
    expect(store.get(clipWizardScriptAtom)).toBe(long);
    expect(mockDraft).not.toHaveBeenCalled();
  });

  it('keeps what the draft says about the script for the storyboard step', () => {
    mockDraft.mockImplementationOnce((_vars, options) =>
      options.onSuccess({
        storyboard: { scenes: [{ type: 'hook' }] },
        credits: 1,
        script: { keptPercent: 82, estimatedSec: 200 },
      }),
    );
    const store = mount();
    fireEvent.click(screen.getByRole('tab', { name: 'com_clipwizard_mode_script' }));
    fireEvent.change(screen.getByTestId('clipwizard-script'), { target: { value: SCRIPT } });
    write();
    expect(store.get(clipWizardScriptResultAtom)).toEqual({ keptPercent: 82, estimatedSec: 200 });
  });

  it('keeps topic mode as before: no mode field in the request', () => {
    mockDraft.mockImplementation(() => undefined);
    mount();
    fireEvent.change(screen.getByRole('textbox', { name: /com_clipwizard_topic_label/ }), {
      target: { value: 'why solar is cheaper' },
    });
    write();
    expect(mockDraft.mock.calls[0][0]).not.toHaveProperty('mode');
    expect(mockDraft.mock.calls[0][0]).not.toHaveProperty('part');
  });
});
