import { cn, Button, TextareaAutosize } from '@librechat/client';
import type { ComponentPropsWithoutRef, ReactElement, ReactNode, Ref } from 'react';
import { NAV_CLEARANCE } from '../parts/rows';

/** The strings the surface draws itself, translated by the caller's own localization. */
export type EditorKey = 'com_ui_message_input' | 'com_ui_cancel' | 'com_ui_saving' | 'com_ui_save';

export type EditorSurfaceProps = {
  label: string;
  localize: (key: EditorKey) => string;
  role?: 'form';
  header?: ReactNode;
  status?: ReactNode;
  action?: ReactNode;
  fieldRef: Ref<HTMLTextAreaElement>;
  saveButtonRef?: Ref<HTMLButtonElement>;
  textarea: Omit<
    ComponentPropsWithoutRef<typeof TextareaAutosize>,
    'aria-label' | 'aria-labelledby'
  >;
  saving: boolean;
  saveDisabled: boolean;
  onCancel: () => void;
  /** Without it the surface draws no Save button, for a backend that cannot store an edit. */
  onSave?: () => void;
};

/**
 * The in-place editor of a message: its field, a status line, and Cancel, Save and the caller's
 * action (a rerun). The caller owns the draft, what each button does, and the localization.
 */
export function EditorSurface({
  label,
  localize,
  role,
  header,
  status,
  action,
  fieldRef,
  saveButtonRef,
  textarea,
  saving,
  saveDisabled,
  onCancel,
  onSave,
}: EditorSurfaceProps): ReactElement {
  return (
    <section
      aria-label={label}
      role={role}
      className={cn('mt-2 flex w-full flex-col gap-2', NAV_CLEARANCE.pad)}
    >
      {header}
      <TextareaAutosize
        focusOutline="hidden"
        variant="message"
        {...textarea}
        ref={fieldRef}
        data-testid="message-text-editor"
        className="max-h-[65vh] min-h-24 w-full resize-y text-start break-words whitespace-pre-wrap md:max-h-[75vh]"
        aria-label={localize('com_ui_message_input')}
      />
      {/* The actions wrap rather than hold one unbreakable row: on a 320px assistant
            turn the identity column and page padding leave less width than the three
            English labels need, and a translated label needs more still. */}
      <footer className="flex flex-wrap items-center justify-between gap-2">
        <span
          className="text-text-secondary line-clamp-2 min-w-0 flex-1 text-xs"
          aria-live="polite"
        >
          {status}
        </span>
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button size="sm" variant="outline" onClick={onCancel} disabled={saving}>
            {localize('com_ui_cancel')}
          </Button>
          {onSave && (
            <Button
              ref={saveButtonRef}
              size="sm"
              variant="outline"
              disabled={saveDisabled}
              onClick={onSave}
            >
              {saving ? localize('com_ui_saving') : localize('com_ui_save')}
            </Button>
          )}
          {action}
        </div>
      </footer>
    </section>
  );
}
