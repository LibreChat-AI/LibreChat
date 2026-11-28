import { Provider, createStore } from 'jotai';
import { MemoryRouter } from 'react-router-dom';
import { act, fireEvent, render, screen } from '@testing-library/react';
import {
  clipWizardAiEditAtom,
  clipWizardAiUndoAtom,
  clipWizardCheckedAtom,
  clipWizardStoryboardAtom,
} from '~/store/clipWizard';
import { wizardConfig } from 'test/clipwizard';
import Storyboard from '../Storyboard';

jest.mock('@librechat/client', () =>
  jest.requireActual<typeof import('test/clipwizard')>('test/clipwizard').withNativeDropdown(),
);
const mockEdit = jest.fn();
const mockValidate = jest.fn();
const mockEstimate = jest.fn();
let mockLoading = false;
jest.mock('~/data-provider', () => ({
  useValidateClipStoryboardMutation: () => ({ mutate: mockValidate, isLoading: false }),
  useClipStyleSampleQuery: () => ({ data: undefined, isLoading: false }),
  useEstimateClipWizardMutation: () => ({ mutate: mockEstimate, isLoading: false }),
  useEditClipWizardMutation: () => ({ mutate: mockEdit, isLoading: mockLoading }),
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key} ${JSON.stringify(values)}` : key,
}));

const sb = {
  title: 't',
  scenes: [
    { type: 'hook', narration: 'one' },
    { type: 'stat', narration: 'two' },
  ],
};
const changed = {
  title: 't',
  scenes: [
    { type: 'hook', narration: 'one' },
    { type: 'stat', narration: 'better' },
  ],
};

function mount() {
  const store = createStore();
  store.set(clipWizardStoryboardAtom, sb);
  store.set(clipWizardCheckedAtom, { storyboard: sb, scenes: 2, durationSec: 6 });
  render(
    <Provider store={store}>
      <MemoryRouter>
        <Storyboard config={wizardConfig} />
      </MemoryRouter>
    </Provider>,
  );
  return store;
}

const ask = (id: string) => fireEvent.click(screen.getByTestId(`clipwizard-ai-ask-${id}`));
const openMenus = () =>
  screen.getAllByTestId(/^clipwizard-scene-menu-/).forEach((button) => fireEvent.click(button));
const part = (value: string) =>
  fireEvent.change(screen.getByTestId('clipwizard-ai-part'), { target: { value } });
const type = (text: string) =>
  fireEvent.change(screen.getByLabelText('com_clipwizard_ai_prompt_label'), {
    target: { value: text },
  });
const apply = () => fireEvent.click(screen.getByRole('button', { name: 'com_clipwizard_ai_send' }));

describe('ClipWizard per-element AI edit', () => {
  beforeEach(() => {
    mockEdit.mockReset();
    mockValidate.mockReset();
    mockEstimate.mockReset();
    mockLoading = false;
  });

  it('no longer shows the generic chat footer', () => {
    mount();
    expect(screen.queryByText('com_clipwizard_chat_title')).toBeNull();
  });

  it('sends the target and instruction, applies the answer, clears the check and keeps one undo', () => {
    mockEdit.mockImplementation((_vars, options) =>
      options.onSuccess({ storyboard: changed, reply: 'Shorter', credits: 3 }),
    );
    const store = mount();
    ask('narration-1');
    type('  make it better ');
    apply();
    expect(mockEdit).toHaveBeenCalledTimes(1);
    expect(mockEdit.mock.calls[0][0]).toMatchObject({
      modelId: 'm1',
      target: { kind: 'narration', scene: 1 },
      instruction: 'make it better',
      storyboard: sb,
    });
    expect(store.get(clipWizardStoryboardAtom)).toBe(changed);
    expect(store.get(clipWizardCheckedAtom)).toBeNull();
    expect(store.get(clipWizardAiEditAtom)).toBeNull();
    expect(screen.getByTestId('clipwizard-ai-done')).toHaveTextContent('Shorter');

    fireEvent.click(screen.getByRole('button', { name: 'com_clipwizard_ai_undo' }));
    expect(store.get(clipWizardStoryboardAtom)).toBe(sb);
    expect(store.get(clipWizardAiUndoAtom)).toBeNull();
    expect(screen.queryByTestId('clipwizard-ai-done')).toBeNull();
  });

  it('hides the undo once the user edits by hand', () => {
    mockEdit.mockImplementation((_vars, options) =>
      options.onSuccess({ storyboard: changed, reply: 'ok', credits: 1 }),
    );
    mount();
    ask('scene-0');
    type('x');
    apply();
    expect(screen.getByTestId('clipwizard-ai-done')).toBeInTheDocument();
    fireEvent.change(screen.getAllByRole('textbox')[0], { target: { value: 'typed' } });
    expect(screen.queryByTestId('clipwizard-ai-done')).toBeNull();
  });

  it('opens one prompt box at a time, for the whole clip too', () => {
    mount();
    ask('storyboard');
    expect(screen.getAllByTestId('clipwizard-ai-box')).toHaveLength(1);
    ask('scene-0');
    part('onScreenText');
    expect(screen.getAllByTestId('clipwizard-ai-box')).toHaveLength(1);
    mockEdit.mockImplementation(() => undefined);
    type('rewrite');
    apply();
    expect(mockEdit.mock.calls[0][0].target).toEqual({ kind: 'onScreenText', scene: 0 });
    fireEvent.click(screen.getByRole('button', { name: 'com_clipwizard_ai_cancel' }));
    expect(screen.queryByTestId('clipwizard-ai-box')).toBeNull();
  });

  it('shows the stable-code notice on a failure and leaves the storyboard alone', () => {
    mockEdit.mockImplementation((_vars, options) =>
      options.onError({ response: { data: { error: { code: 'provider_failed' } } } }),
    );
    const store = mount();
    ask('scene-0');
    part('sceneType');
    type('x');
    apply();
    expect(screen.getByTestId('clipwizard-error')).toHaveTextContent(
      'com_clipwizard_error_provider',
    );
    expect(store.get(clipWizardStoryboardAtom)).toBe(sb);
  });

  it('shows progress and disables sending while the model works', () => {
    mockLoading = true;
    mount();
    ask('scene-1');
    expect(screen.getByTestId('clipwizard-ai-loading')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'com_clipwizard_ai_send' })).toBeDisabled();
  });

  it('drops an answer that arrives after a manual edit', () => {
    let finish: (() => void) | undefined;
    mockEdit.mockImplementation((_vars, options) => {
      finish = () => options.onSuccess({ storyboard: changed, reply: 'late', credits: 1 });
    });
    const store = mount();
    ask('narration-1');
    type('x');
    apply();
    fireEvent.change(screen.getAllByLabelText('com_clipwizard_scene_narration')[0], {
      target: { value: 'mine' },
    });
    const mine = store.get(clipWizardStoryboardAtom);
    act(() => finish?.());
    expect(store.get(clipWizardStoryboardAtom)).toBe(mine);
    expect(screen.getByText('com_clipwizard_ai_stale')).toBeInTheDocument();
  });

  it('manual editing makes no model or network call', () => {
    const store = mount();
    openMenus();
    fireEvent.change(screen.getAllByRole('textbox')[0], { target: { value: 'typed' } });
    fireEvent.click(screen.getAllByRole('button', { name: /com_clipwizard_scene_down/ })[0]);
    fireEvent.click(screen.getAllByRole('button', { name: /com_clipwizard_scene_delete/ })[0]);
    expect(store.get(clipWizardStoryboardAtom)?.scenes).toHaveLength(1);
    expect(mockEdit).not.toHaveBeenCalled();
    expect(mockValidate).not.toHaveBeenCalled();
    expect(mockEstimate).not.toHaveBeenCalled();
  });
});
