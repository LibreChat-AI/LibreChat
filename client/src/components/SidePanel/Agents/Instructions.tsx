import { useId, useContext, useMemo, useState } from 'react';
import { Radio, labelVariants } from '@librechat/client';
import { Controller, useWatch, useFormContext } from 'react-hook-form';
import type { AgentForm } from '~/common';
import InstructionsPromptFields, { fieldWrapperClass, LoadError } from './InstructionsPromptFields';
import { headingClass, HeadingContext } from '~/components/Workspace/Page/Section';
import { useWorkspace } from '~/components/Workspace/presentation';
import { VariableEditor } from '~/components/Variables';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

/** Status of the expanded agent query that `instructionsPrompt` arrives on. A
 * persisted agent's basic projection never carries `instructionsPrompt`, so this
 * section stays in a disabled loading (or error) state until the expanded query
 * resolves, rather than briefly reading the link as absent. */
export type InstructionsPromptStatus = 'ready' | 'loading' | 'error';

/** Two-way segmented toggle between the inline editor and a linked prompt group, matching the
 *  skills mode control so the section headers read as one set. */
function SourceToggle({ disabled = false }: { disabled?: boolean }) {
  const localize = useLocalize();
  const labelId = useId();
  const { control } = useFormContext<AgentForm>();
  const options = useMemo(
    () => [
      { value: 'inline', label: localize('com_agents_instructions_source_inline') },
      { value: 'prompt', label: localize('com_agents_instructions_source_prompt') },
    ],
    [localize],
  );

  return (
    <Controller
      name="instructionsSource"
      control={control}
      render={({ field }) => (
        <>
          <span id={labelId} className="sr-only">
            {localize('com_agents_instructions_source_toggle_aria')}
          </span>
          <Radio
            options={options}
            value={field.value}
            onChange={field.onChange}
            disabled={disabled}
            size="sm"
            aria-labelledby={labelId}
          />
        </>
      )}
    />
  );
}

export default function Instructions({
  promptStatus = 'ready',
  onRetryLoad,
}: {
  promptStatus?: InstructionsPromptStatus;
  onRetryLoad?: () => void;
}) {
  const localize = useLocalize();
  const { control } = useFormContext<AgentForm>();
  const instructionsSource = useWatch({ control, name: 'instructionsSource' });
  const isPromptMode = instructionsSource === 'prompt';
  const isReady = promptStatus === 'ready';
  const [actionsContainer, setActionsContainer] = useState<HTMLDivElement | null>(null);
  const workspace = useWorkspace();
  const Heading = useContext(HeadingContext);

  return (
    <div className={workspace ? 'flex min-h-0 flex-1 flex-col gap-2' : 'mb-3 flex flex-col gap-2'}>
      {/* On a phone the choice of source takes a line of its own where a longer word needs it. The
       * room of the two actions stays while they are hidden, so the choice never moves on a tap. */}
      <div
        className={cn(
          'flex items-center justify-between gap-3 max-md:flex-wrap max-md:gap-x-2 max-md:gap-y-1',
          workspace && 'min-h-8 flex-wrap gap-y-1',
        )}
      >
        <Heading
          className={cn(
            workspace ? headingClass : labelVariants({ variant: 'section' }),
            'max-md:grow',
          )}
          data-testid="instructions-heading"
        >
          {localize('com_ui_instructions')}
        </Heading>
        <div
          className={cn(
            'flex shrink-0 items-center gap-2 max-md:contents',
            workspace && 'contents',
          )}
        >
          <div className={cn('max-md:min-h-11 max-md:min-w-24', workspace && 'ms-auto')}>
            <div
              ref={setActionsContainer}
              hidden={!workspace && (!isReady || isPromptMode)}
              className={workspace && (!isReady || isPromptMode) ? 'invisible' : undefined}
            />
          </div>
          <SourceToggle disabled={!isReady} />
        </div>
      </div>

      {/* The expanded agent query (the only source of `instructionsPrompt`) has not
       * resolved yet: nothing here is derived from the basic projection, which would
       * otherwise read a linked agent as unlinked. The toggle stays disabled above so
       * a save cannot carry an instructions change until the real link is known. */}
      {!isReady && promptStatus === 'error' && (
        <LoadError forbidden={false} onRetry={onRetryLoad ?? (() => {})} />
      )}
      {!isReady && promptStatus !== 'error' && (
        <div className={fieldWrapperClass}>{localize('com_ui_loading')}</div>
      )}

      {isReady && isPromptMode && <InstructionsPromptFields />}

      {isReady && (
        <Controller
          name="instructions"
          control={control}
          render={({ field, fieldState: { error } }) => (
            <div
              data-testid="instructions-inline-panel"
              className={cn(
                'flex flex-col',
                workspace && 'min-h-0 flex-1',
                isPromptMode && 'hidden',
              )}
            >
              <VariableEditor
                id="instructions"
                variant={workspace ? 'editor' : undefined}
                actionsContainer={actionsContainer}
                label={localize('com_ui_instructions')}
                value={field.value ?? ''}
                onChange={field.onChange}
                onBlur={field.onBlur}
                inputRef={field.ref}
                placeholder={localize('com_agents_instructions_placeholder')}
                className={
                  /* The page's stylesheet says how low the field may get before the page scrolls. */
                  workspace
                    ? 'min-h-(--agent-instructions-min) flex-1 resize-none'
                    : 'min-h-[5.5rem] resize-y'
                }
                containerClassName={workspace ? 'min-h-0 flex-1' : undefined}
                labelClassName={workspace ? 'sr-only w-px' : 'sr-only'}
                rows={3}
                required={!isPromptMode}
                invalid={error != null}
              />
              {error && (
                <span
                  className="text-text-destructive mt-1 text-xs transition duration-300 ease-in-out"
                  role="alert"
                >
                  {localize('com_ui_field_required')}
                </span>
              )}
            </div>
          )}
        />
      )}
    </div>
  );
}
