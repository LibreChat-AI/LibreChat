import { useId, useMemo, useRef, useState } from 'react';
import { Label, Radio, Textarea } from '@librechat/client';
import { Controller, useFormContext } from 'react-hook-form';
import type { PromptValues } from './values';
import VariablesDropdown from '~/components/Prompts/editor/VariablesDropdown';
import { useLocalize } from '~/hooks';
import Preview from './Preview';

type Mode = 'write' | 'preview';

/** The prompt's text. Writing and previewing share one box, so switching between them keeps
 *  the field where it is; the variables menu sits beside the switch because it writes into
 *  the same text. */
export default function Body({
  readOnly,
  portal = true,
  minRows,
}: {
  readOnly: boolean;
  /** Menus opened from a dialog stay inside it, which locks pointer events outside. */
  portal?: boolean;
  /** A box with a fixed height instead of one that fills what the page leaves. */
  minRows?: number;
}) {
  const localize = useLocalize();
  const toggleId = useId();
  const ref = useRef<HTMLTextAreaElement | null>(null);
  const [mode, setMode] = useState<Mode>('write');
  const {
    control,
    formState: { errors },
  } = useFormContext<PromptValues>();
  const options = useMemo(
    () => [
      { value: 'write', label: localize('com_ui_skill_write') },
      { value: 'preview', label: localize('com_ui_preview') },
    ],
    [localize],
  );
  const error = errors.prompt?.message;
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-1">
      <div className="flex min-h-9 items-center justify-between gap-3">
        <Label htmlFor="prompt-text" className="w-auto shrink-0 text-sm font-medium">
          {localize('com_ui_prompt_text')}
          <span className="text-status-error ms-1" aria-hidden="true">
            *
          </span>
        </Label>
        <div className="flex min-w-0 flex-1 items-center justify-end gap-2">
          {error != null && (
            <span
              id="prompt-text-error"
              role="alert"
              title={error}
              className="text-status-error truncate text-xs"
            >
              {error}
            </span>
          )}
          {!readOnly && mode === 'write' && (
            <VariablesDropdown fieldName="prompt" finalFocus={ref} portal={portal} />
          )}
          <span id={toggleId} className="sr-only">
            {localize('com_ui_prompt_text_mode')}
          </span>
          <Radio
            options={options}
            value={mode}
            onChange={(value) => setMode(value === 'preview' ? 'preview' : 'write')}
            size="sm"
            aria-labelledby={toggleId}
            className="shrink-0"
          />
        </div>
      </div>
      <Controller
        name="prompt"
        control={control}
        rules={{
          validate: (value) => value.trim() !== '' || localize('com_ui_prompt_text_required'),
        }}
        render={({ field }) =>
          mode === 'write' ? (
            <Textarea
              {...field}
              ref={(el: HTMLTextAreaElement | null) => {
                field.ref(el);
                ref.current = el;
              }}
              id="prompt-text"
              variant="code"
              rows={minRows}
              readOnly={readOnly}
              spellCheck={false}
              placeholder={localize('com_ui_prompt_text_placeholder')}
              aria-required={true}
              aria-invalid={error != null}
              aria-describedby={error != null ? 'prompt-text-error' : undefined}
              className="min-h-40 flex-1"
            />
          ) : (
            <div
              id="prompt-text"
              role="region"
              aria-label={localize('com_ui_preview')}
              tabIndex={0}
              className="border-border-control focus-visible:ring-focus-control min-h-40 flex-1 overflow-y-auto rounded-lg border px-3 py-2 focus-visible:ring-2 focus-visible:outline-hidden has-[>[data-empty-state]]:flex has-[>[data-empty-state]]:flex-col"
            >
              <Preview content={field.value} />
            </div>
          )
        }
      />
    </div>
  );
}
