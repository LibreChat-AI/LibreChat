import { useId, useRef, useEffect } from 'react';
import { NAV_CLEARANCE, PluginNotice } from '@librechat/chat/components';
import { Alert, Radio, Button, TextareaAutosize } from '@librechat/client';
import type { PluginRefusal } from '@librechat/chat';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

export type Draft = { role: 'user' | 'assistant'; text: string };

type Props = {
  draft: Draft;
  saving: boolean;
  reason?: string;
  notice?: string;
  /** Why a plugin did not let the text in. */
  held?: PluginRefusal | null;
  onChange: (draft: Draft) => void;
  onSave: () => void;
  /** Saves without the check that failed. */
  onSkip?: () => void;
  onCancel: () => void;
};

export default function Editor({
  draft,
  saving,
  reason,
  notice,
  held,
  onChange,
  onSave,
  onSkip,
  onCancel,
}: Props) {
  const localize = useLocalize();
  const roleId = useId();
  const reasonId = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (!saving) field.current?.focus({ preventScroll: true });
  }, [saving]);
  const disabled = saving || !!reason || !draft.text.trim();
  return (
    <section
      role="form"
      aria-label={localize('com_ui_playground_add')}
      className={cn(
        'border-border-light bg-surface-secondary rounded-theme-surface my-2 flex w-full flex-col gap-2 border p-3',
        NAV_CLEARANCE.pad,
      )}
    >
      <span id={roleId} className="sr-only">
        {localize('com_ui_role')}
      </span>
      <div className="flex">
        <Radio
          aria-labelledby={roleId}
          size="sm"
          tone="raised"
          value={draft.role}
          disabled={saving}
          options={[
            { value: 'assistant', label: localize('com_ui_assistant') },
            { value: 'user', label: localize('com_ui_user') },
          ]}
          onChange={(role) => {
            if (role === 'user' || role === 'assistant') onChange({ ...draft, role });
          }}
        />
      </div>
      <div className="message-editor-text">
        <TextareaAutosize
          ref={field}
          variant="framed"
          minRows={2}
          maxRows={12}
          value={draft.text}
          disabled={saving}
          dir="auto"
          data-testid="playground-text"
          aria-label={localize('com_ui_message_input')}
          aria-describedby={reason ? reasonId : undefined}
          aria-keyshortcuts="Control+Enter Meta+Enter Control+S Meta+S Escape"
          className="w-full resize-none"
          onChange={(event) => onChange({ ...draft, text: event.target.value })}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && !saving) {
              event.preventDefault();
              onCancel();
            }
            const chord = event.ctrlKey || event.metaKey;
            if (chord && (event.key === 'Enter' || event.key.toLowerCase() === 's')) {
              event.preventDefault();
              if (!disabled) onSave();
            }
          }}
        />
      </div>
      {held != null && (
        <PluginNotice
          saving
          refusal={held}
          disabled={disabled}
          outcome={localize('com_ui_plugin_save_here')}
          onRetry={onSave}
          onSkip={onSkip}
        />
      )}
      {notice && (
        <Alert role="status" variant="neutral">
          {notice}
        </Alert>
      )}
      {reason && (
        <Alert id={reasonId} variant="neutral">
          {reason}
        </Alert>
      )}
      <div className="flex items-center justify-end gap-2">
        <Button type="button" size="sm" variant="outline" disabled={saving} onClick={onCancel}>
          {localize('com_ui_cancel')}
        </Button>
        <Button type="button" size="sm" variant="submit" disabled={disabled} onClick={onSave}>
          {saving ? localize('com_ui_saving') : localize('com_ui_save')}
        </Button>
      </div>
    </section>
  );
}
