import { useCallback, useRef, useState } from 'react';
import { getDefaultStore } from 'jotai';
import { MessagesSquare, NotebookPen } from 'lucide-react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import type { NavLink } from '~/common';
import {
  DEFAULT_PANEL,
  activePanelAtom,
  ActivePanelProvider,
} from '~/Providers/ActivePanelContext';
import { useRegisterLeaveGuard } from '~/components/Workspace/Page/guard';
import Leave from '~/components/Workspace/Page/Leave';
import Switcher from '../Switcher';

jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));

const links: NavLink[] = [
  { id: DEFAULT_PANEL, title: 'com_ui_chats', icon: MessagesSquare },
  { id: 'prompts', title: 'com_ui_prompts', icon: NotebookPen },
];

const BACK = 'editor back control';

/** Asks the way the automation editors do: its own dialog, returning focus to its own control. */
function Editor() {
  const back = useRef<HTMLButtonElement>(null);
  const [pending, setPending] = useState<{ go: () => void } | null>(null);
  const ask = useCallback((go: () => void) => setPending({ go }), []);
  useRegisterLeaveGuard(true, ask, { panel: true });
  return (
    <>
      <button ref={back} type="button">
        {BACK}
      </button>
      <Leave
        open={pending != null}
        triggerRef={back}
        onOpenChange={(open) => !open && setPending(null)}
        onSave={jest.fn()}
        onDiscard={() => {
          setPending(null);
          pending?.go();
        }}
      />
    </>
  );
}

const renderSwitcher = () =>
  render(
    <ActivePanelProvider>
      <Switcher links={links} />
      <Editor />
    </ActivePanelProvider>,
  );

const choosePrompts = async () => {
  fireEvent.click(screen.getByTestId('panel-switcher-button'));
  fireEvent.click(await screen.findByRole('menuitemcheckbox', { name: 'com_ui_prompts' }));
  await screen.findByRole('dialog');
};

describe('Switcher beside an unsaved editor', () => {
  beforeEach(() => getDefaultStore().set(activePanelAtom, DEFAULT_PANEL));

  it('keeps the section and returns focus to the editor when the user stays', async () => {
    renderSwitcher();
    await choosePrompts();
    expect(getDefaultStore().get(activePanelAtom)).toBe(DEFAULT_PANEL);

    fireEvent.click(screen.getByRole('button', { name: 'com_agents_editor_leave_keep' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole('button', { name: BACK })).toHaveFocus());
    expect(getDefaultStore().get(activePanelAtom)).toBe(DEFAULT_PANEL);
  });

  it('opens the chosen section once the edits are discarded', async () => {
    renderSwitcher();
    await choosePrompts();
    fireEvent.click(screen.getByRole('button', { name: 'com_agents_editor_leave_discard' }));
    expect(getDefaultStore().get(activePanelAtom)).toBe('prompts');
  });
});

it('marks the page in the menu without renaming the drawer contents', async () => {
  getDefaultStore().set(activePanelAtom, DEFAULT_PANEL);
  render(
    <ActivePanelProvider>
      <Switcher links={links} currentPage="prompts" />
    </ActivePanelProvider>,
  );
  const button = screen.getByTestId('panel-switcher-button');
  expect(button).toHaveTextContent('com_ui_chats');
  fireEvent.click(button);
  expect(
    await screen.findByRole('menuitemcheckbox', { name: 'com_ui_prompts', checked: true }),
  ).toBeVisible();
});
