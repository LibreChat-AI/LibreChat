import { useId, useRef, useEffect } from 'react';
import {
  Alert,
  Radio,
  Button,
  TooltipAnchor,
  TextareaAutosize,
  useLocalize,
} from '@librechat/client';

export type Draft = { role: 'user' | 'assistant'; text: string };

type Props = {
  draft: Draft;
  replies: number;
  correcting: boolean;
  saving: boolean;
  reason?: string;
  onChange: (draft: Draft) => void;
  onSave: () => void;
  onCancel: () => void;
};

export default function Editor({
  draft,
  replies,
  correcting,
  saving,
  reason,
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
  const save = (
    <Button
      type="submit"
      disabled={saving || !!reason || !draft.text.trim()}
      aria-describedby={reason ? reasonId : undefined}
    >
      {localize(correcting ? 'com_ui_save' : 'com_ui_playground_insert')}
    </Button>
  );
  return (
    <form
      aria-label={localize(correcting ? 'com_ui_edit' : 'com_ui_playground_insert')}
      className="border-border-light bg-surface-primary space-y-3 rounded-xl border p-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (!saving && !reason && draft.text.trim()) onSave();
      }}
    >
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
      <TextareaAutosize
        ref={field}
        value={draft.text}
        disabled={saving}
        aria-label={localize('com_ui_message_input')}
        className="w-full"
        onChange={(event) => onChange({ ...draft, text: event.target.value })}
      />
      {!correcting && (
        <p className="text-text-secondary text-sm">
          {localize('com_ui_playground_branches', { count: replies })}
        </p>
      )}
      {reason && (
        <Alert id={reasonId} variant="neutral">
          {reason}
        </Alert>
      )}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" disabled={saving} onClick={onCancel}>
          {localize('com_ui_cancel')}
        </Button>
        {reason ? (
          <TooltipAnchor
            description={reason}
            render={
              <span tabIndex={0} aria-describedby={reasonId}>
                {save}
              </span>
            }
          />
        ) : (
          save
        )}
      </div>
    </form>
  );
}
