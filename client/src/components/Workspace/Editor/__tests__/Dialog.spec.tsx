import { useState } from 'react';
import { Button } from '@librechat/client';
import userEvent from '@testing-library/user-event';
import { render, screen, waitFor } from '@testing-library/react';
import EditorDialog, { EditorOpener, useEditorFocus } from '../Dialog';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

jest.mock('~/components/Workspace/Page/guard', () => ({
  useUnloadGuard: jest.fn(),
}));

function Harness({
  initialDirty = false,
  readOnly = false,
  onSaveAndClose,
}: {
  initialDirty?: boolean;
  readOnly?: boolean;
  onSaveAndClose?: (close: () => void) => void;
}) {
  const [open, setOpen] = useState(false);
  const [phase, setPhase] = useState<'form' | 'versions'>('form');
  const [dirty, setDirty] = useState(initialDirty);

  return (
    <div>
      <Button type="button" aria-label="Open editor" onClick={() => setOpen(true)} />
      {open && (
        <EditorOpener>
          <EditorBody
            phase={phase}
            dirty={dirty}
            readOnly={readOnly}
            onPhaseChange={setPhase}
            onDirtyChange={setDirty}
            onClose={() => setOpen(false)}
            onSaveAndClose={onSaveAndClose}
          />
        </EditorOpener>
      )}
    </div>
  );
}

function EditorBody({
  phase,
  dirty,
  readOnly,
  onPhaseChange,
  onDirtyChange,
  onClose,
  onSaveAndClose,
}: {
  phase: 'form' | 'versions';
  dirty: boolean;
  readOnly: boolean;
  onPhaseChange: (next: 'form' | 'versions') => void;
  onDirtyChange: (next: boolean) => void;
  onClose: () => void;
  onSaveAndClose?: (close: () => void) => void;
}) {
  useEditorFocus('editor-first-field', !readOnly);

  return (
    <EditorDialog
      title="Edit item"
      className="w-11/12 md:max-w-2xl"
      dirty={dirty}
      focusId="editor-first-field"
      readOnly={readOnly}
      onClose={onClose}
      onSaveAndClose={onSaveAndClose}
      main={
        <div data-testid="editor-main">
          <Button
            type="button"
            aria-label="Toggle phase"
            onClick={() => onPhaseChange(phase === 'form' ? 'versions' : 'form')}
          />
          {phase === 'form' ? (
            <div data-testid="phase-form">
              <input
                id="editor-first-field"
                aria-label="Item name"
                onChange={() => onDirtyChange(true)}
              />
            </div>
          ) : (
            <div data-testid="phase-versions" />
          )}
        </div>
      }
      buttons={<Button type="button" variant="submit" aria-label="Save" />}
    />
  );
}

describe('EditorDialog', () => {
  it('switches phases without invoking WAAPI height animations or clipping overflow', async () => {
    const user = userEvent.setup();
    const animateSpy = jest.fn();
    const originalAnimate = HTMLElement.prototype.animate;
    HTMLElement.prototype.animate = animateSpy;

    try {
      render(<Harness />);
      await user.click(screen.getByRole('button', { name: 'Open editor' }));

      const dialog = screen.getByRole('dialog', { name: 'Edit item' });
      const field = screen.getByLabelText('Item name');
      expect(field).toHaveFocus();

      const toggle = screen.getByRole('button', { name: 'Toggle phase' });
      await user.click(toggle);
      expect(screen.getByTestId('phase-versions')).toBeInTheDocument();

      await user.click(toggle);
      expect(screen.getByTestId('phase-form')).toBeInTheDocument();

      await user.click(toggle);
      expect(screen.getByTestId('phase-versions')).toBeInTheDocument();

      expect(animateSpy).not.toHaveBeenCalled();
      const mainContainer = screen.getByTestId('editor-main').parentElement;
      expect(mainContainer?.style.overflow).toBe('');
      expect(dialog).toBeInTheDocument();
    } finally {
      HTMLElement.prototype.animate = originalAnimate;
    }
  });

  it('restores focus to the opener after closing cleanly', async () => {
    const user = userEvent.setup();
    render(<Harness />);

    const opener = screen.getByRole('button', { name: 'Open editor' });
    await user.click(opener);
    expect(screen.getByRole('dialog', { name: 'Edit item' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Edit item' })).not.toBeInTheDocument();
    });
    expect(opener).toHaveFocus();
  });

  it('prompts before discarding dirty edits and supports keep editing, discard, and save', async () => {
    const user = userEvent.setup();
    const onSaveAndClose = jest.fn((close: () => void) => close());
    render(<Harness initialDirty={true} onSaveAndClose={onSaveAndClose} />);

    await user.click(screen.getByRole('button', { name: 'Open editor' }));
    await user.keyboard('{Escape}');

    expect(
      screen.getByRole('dialog', { name: 'com_agents_editor_leave_title' }),
    ).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'com_agents_editor_leave_keep' }));
    expect(screen.getByRole('dialog', { name: 'Edit item' })).toBeInTheDocument();

    await user.keyboard('{Escape}');
    await user.click(screen.getByRole('button', { name: 'com_agents_editor_leave_save' }));
    expect(onSaveAndClose).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Edit item' })).not.toBeInTheDocument();
    });
  });

  it('renders a Close button alone when readOnly is true', async () => {
    const user = userEvent.setup();
    render(<Harness readOnly={true} />);

    await user.click(screen.getByRole('button', { name: 'Open editor' }));
    expect(screen.getByRole('button', { name: 'com_ui_close' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
  });
});
