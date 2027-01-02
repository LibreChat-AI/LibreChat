import { useId, useMemo, useState } from 'react';
import { Label, Radio, Textarea } from '@librechat/client';
import { Controller, useFormContext } from 'react-hook-form';
import { SKILL_BODY_MAX_LENGTH } from 'librechat-data-provider';
import type { SkillValues } from './values';
import { useLocalize } from '~/hooks';
import Preview from './Preview';
import { cn } from '~/utils';

type Mode = 'write' | 'preview';

/** The skill's instructions: the markdown an agent reads when it uses the skill. Writing and
 *  previewing share one box, so switching between them keeps the field where it is. */
export default function Body({
  skillId,
  readOnly,
  minRows,
}: {
  skillId: string;
  readOnly: boolean;
  /** A box with a fixed height instead of one that fills what the page leaves. */
  minRows?: number;
}) {
  const localize = useLocalize();
  const toggleId = useId();
  const [mode, setMode] = useState<Mode>('write');
  const {
    control,
    formState: { errors },
  } = useFormContext<SkillValues>();
  const options = useMemo(
    () => [
      { value: 'write', label: localize('com_ui_skill_write') },
      { value: 'preview', label: localize('com_ui_preview') },
    ],
    [localize],
  );
  const error = errors.body?.message;
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-1">
      <div className="flex min-h-9 items-center justify-between gap-3">
        <Label htmlFor="skill-body" className="w-auto shrink-0 text-sm font-medium">
          {localize('com_ui_skill_instructions')}
        </Label>
        <div className="flex min-w-0 flex-1 items-center justify-end gap-3">
          {error != null && (
            <span
              id="skill-body-error"
              role="alert"
              title={error}
              className="text-status-error truncate text-xs"
            >
              {error}
            </span>
          )}
          <span id={toggleId} className="sr-only">
            {localize('com_ui_skill_instructions_mode')}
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
        name="body"
        control={control}
        rules={{
          maxLength: {
            value: SKILL_BODY_MAX_LENGTH,
            message: localize('com_ui_skill_instructions_too_long', {
              0: String(SKILL_BODY_MAX_LENGTH),
            }),
          },
        }}
        render={({ field }) =>
          mode === 'write' ? (
            <Textarea
              {...field}
              id="skill-body"
              variant="code"
              rows={minRows}
              readOnly={readOnly}
              spellCheck={false}
              placeholder={localize('com_ui_skill_instructions_placeholder')}
              aria-invalid={error != null}
              aria-describedby={error != null ? 'skill-body-error' : undefined}
              className="min-h-40 flex-1"
            />
          ) : (
            <div
              id="skill-body"
              role="region"
              aria-label={localize('com_ui_preview')}
              tabIndex={0}
              className={cn(
                'border-border-control focus-visible:ring-focus-control min-h-40 min-w-0 flex-1 overflow-y-auto rounded-lg border px-3 py-2 focus-visible:ring-2 focus-visible:outline-hidden',
                minRows != null && 'min-h-56',
              )}
            >
              <Preview content={field.value} skillId={skillId} path="SKILL.md" />
            </div>
          )
        }
      />
    </div>
  );
}
