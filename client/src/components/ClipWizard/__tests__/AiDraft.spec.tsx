import { Provider, createStore } from 'jotai';
import { MemoryRouter } from 'react-router-dom';
import { act, fireEvent, render, screen } from '@testing-library/react';
import {
  clipWizardDraftingAtom,
  clipWizardSettingsAtom,
  clipWizardSettingsConfirmedAtom,
  clipWizardStepAtom,
  clipWizardStoryboardAtom,
  clipWizardTopicAtom,
} from '~/store/clipWizard';
import { wizardConfig as config } from 'test/clipwizard';
import Settings from '../Settings';
import Topic from '../Topic';

jest.mock('@librechat/client', () =>
  jest.requireActual<typeof import('test/clipwizard')>('test/clipwizard').withNativeDropdown(),
);
const mockDraft = jest.fn();
let hookOptions: { onSuccess: (r: unknown) => void; onError: (e: unknown) => void };
jest.mock('~/data-provider', () => ({
  useDraftClipWizardMutation: (options: typeof hookOptions) => {
    hookOptions = options;
    return { mutate: mockDraft, isLoading: false };
  },
  useClipVoiceSampleMutation: () => ({ mutate: jest.fn() }),
  useClipStyleSampleQuery: () => ({ data: undefined, isLoading: false }),
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

const drafted = { title: 'Solar', scenes: [{ type: 'hook', narration: 'Hello' }] };

function mount(ui: JSX.Element) {
  const store = createStore();
  store.set(clipWizardTopicAtom, 'why solar is cheaper');
  render(
    <Provider store={store}>
      <MemoryRouter>{ui}</MemoryRouter>
    </Provider>,
  );
  return store;
}

describe('ClipWizard AI draft still asks for the settings', () => {
  beforeEach(() => mockDraft.mockReset());

  it('sends the first draft click to the settings step without calling the model', () => {
    const store = mount(<Topic config={config} />);
    expect(screen.getByTestId('clipwizard-settings-first')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'com_clipwizard_draft_write' }));
    expect(mockDraft).not.toHaveBeenCalled();
    expect(store.get(clipWizardStepAtom)).toBe('settings');
  });

  it('drafts from the settings step with the settings the user chose, then moves on', () => {
    const store = mount(<Settings config={config} />);
    expect(screen.getByTestId('clipwizard-settings-before-draft')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '16:9' }));
    fireEvent.click(screen.getByRole('button', { name: 'com_clipwizard_draft_write' }));
    expect(mockDraft.mock.calls[0][0]).toMatchObject({
      topic: 'why solar is cheaper',
      settings: { aspectRatio: '16:9' },
    });
    expect(mockDraft.mock.calls[0][0].settings).not.toHaveProperty('targetDurationSec');
    expect(store.get(clipWizardSettingsConfirmedAtom)).toBe(true);
    act(() => hookOptions.onSuccess({ storyboard: drafted }));
    expect(store.get(clipWizardStoryboardAtom)).toEqual(drafted);
    expect(store.get(clipWizardStepAtom)).toBe('storyboard');
  });

  it('shows the length as automatic and sends a target only after the user chooses one', () => {
    mount(<Settings config={config} />);
    expect(screen.getByTestId('clipwizard-duration-auto-hint')).toBeInTheDocument();
    expect(screen.getByTestId('clipwizard-duration-estimate')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('clipwizard-duration-manual'));
    fireEvent.click(screen.getByRole('button', { name: 'com_clipwizard_draft_write' }));
    expect(mockDraft.mock.calls[0][0].settings).toMatchObject({ targetDurationSec: 30 });
  });

  it('lets the user change settings after drafting and write again, with a warning', () => {
    const store = mount(<Settings config={config} />);
    act(() => {
      store.set(clipWizardStoryboardAtom, drafted);
      store.set(clipWizardSettingsAtom, {
        aspectRatio: '1:1',
        targetDurationSec: 45,
        durationMode: 'manual',
      });
    });
    expect(screen.getByTestId('clipwizard-settings-rewrite-hint')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('clipwizard-rewrite'));
    expect(mockDraft.mock.calls[0][0]).toMatchObject({
      settings: { aspectRatio: '1:1', targetDurationSec: 45 },
    });
  });

  it('keeps a draft that finishes after the user left the step', () => {
    const store = mount(<Settings config={config} />);
    fireEvent.click(screen.getByRole('button', { name: 'com_clipwizard_draft_write' }));
    expect(store.get(clipWizardDraftingAtom)).toBe(true);
    act(() => store.set(clipWizardStepAtom, 'topic'));
    act(() => hookOptions.onSuccess({ storyboard: drafted }));
    expect(store.get(clipWizardDraftingAtom)).toBe(false);
    expect(store.get(clipWizardStoryboardAtom)).toEqual(drafted);
  });
});
