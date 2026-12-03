import { useId, useRef, useEffect } from 'react';
import { Alert, Radio, useLocalize } from '@librechat/client';
import { EditorSurface } from '../Messages/Content/EditMessage';

export type Draft = { role: 'user' | 'assistant'; text: string };

type Props = {
  draft: Draft;
  saving: boolean;
  reason?: string;
  notice?: string;
  onChange: (draft: Draft) => void;
  onSave: () => void;
  onCancel: () => void;
};

export default function Editor({
  draft,
  saving,
  reason,
  notice,
  onChange,
  onSave,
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
    <EditorSurface
      label={localize('com_ui_playground_insert')}
      role="form"
      fieldRef={field}
      header={
        <>
          <span id={roleId} className="sr-only">
            {localize('com_ui_role')}
          </span>
          <Radio
            aria-labelledby={roleId}
            size="sm"
            value={draft.role}
            disabled={saving}
            options={[
              { value: 'user', label: localize('com_ui_user') },
              { value: 'assistant', label: localize('com_ui_assistant') },
            ]}
            onChange={(role) => {
              if (role === 'user' || role === 'assistant') onChange({ ...draft, role });
            }}
          />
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
        </>
      }
      textarea={{
        value: draft.text,
        disabled: saving,
        dir: 'auto',
        'aria-describedby': reason ? reasonId : undefined,
        'aria-keyshortcuts': 'Control+S Meta+S Escape',
        onChange: (event) => onChange({ ...draft, text: event.target.value }),
        onKeyDown: (event) => {
          if (event.key === 'Escape' && !saving) {
            event.preventDefault();
            onCancel();
          }
          if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
            event.preventDefault();
            if (!disabled) onSave();
          }
        },
      }}
      saving={saving}
      saveDisabled={disabled}
      onSave={onSave}
      onCancel={onCancel}
    />
  );
}
