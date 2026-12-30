import { useId, useContext, useEffect, useLayoutEffect, useRef } from 'react';
import { Plus, X } from 'lucide-react';
import { Constants } from 'librechat-data-provider';
import { Controller, useFormContext, useWatch } from 'react-hook-form';
import { Input, Label, Button, TooltipAnchor } from '@librechat/client';
import type { ReactNode } from 'react';
import type { AgentForm } from '~/common';
import { headingClass, HeadingContext } from '~/components/Workspace/Page/Section';
import { useWorkspace } from '~/components/Workspace/presentation';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

/** Runs `action` at once, or after a press that is under way has ended. What it changes can move
 *  the page, and the press would then miss the button it began on. A press that turns into a drag
 *  ends without a `mouseup`. What runs late is the action as it is by then. */
function useAfterPress(action: () => void) {
  const latest = useRef(action);
  latest.current = action;
  const pressed = useRef(false);
  const waiting = useRef(false);
  useEffect(() => {
    const down = (event: MouseEvent) => {
      pressed.current = event.button === 0;
    };
    const end = () => {
      pressed.current = false;
      if (waiting.current) {
        waiting.current = false;
        latest.current();
      }
    };
    window.addEventListener('mousedown', down, true);
    window.addEventListener('mouseup', end, true);
    window.addEventListener('dragend', end, true);
    return () => {
      window.removeEventListener('mousedown', down, true);
      window.removeEventListener('mouseup', end, true);
      window.removeEventListener('dragend', end, true);
    };
  }, []);
  return () => {
    if (pressed.current) {
      waiting.current = true;
      return;
    }
    action();
  };
}

/** One starter, or the line a new one is typed on. A panel keeps the action beside the
 *  field; a page seats it inside, so the line reads as one control and an empty line
 *  and a filled one have the same anatomy. */
function Row({
  page,
  input,
  action,
  leading = false,
  onLeave,
}: {
  page: boolean;
  input: ReactNode;
  action: ReactNode;
  leading?: boolean;
  /** Focus went somewhere else than the row's own field and button. */
  onLeave?: () => void;
}) {
  if (!page) {
    return (
      <div className="flex items-center gap-1">
        {input}
        {action}
      </div>
    );
  }
  return (
    <div
      className="relative"
      onBlur={(event) => {
        /* Another window taking over leaves the focus here. */
        const stays =
          event.currentTarget.contains(event.relatedTarget) ||
          document.activeElement === event.target;
        if (!stays) {
          onLeave?.();
        }
      }}
    >
      {input}
      <div
        className={cn(
          'pointer-events-none absolute inset-y-0 flex items-center [&_button]:pointer-events-auto',
          leading ? 'inset-s-1' : 'inset-e-1',
        )}
      >
        {action}
      </div>
    </div>
  );
}

function StartersField({
  value,
  onChange,
  draft,
  setDraft,
  page,
}: {
  value: string[];
  onChange: (value: string[]) => void;
  draft: string;
  setDraft: (draft: string) => void;
  page: boolean;
}) {
  const localize = useLocalize();
  const last = useRef<HTMLInputElement>(null);
  const entry = useRef<HTMLInputElement>(null);
  /** Somebody is on the line, which still holds once the line has gone from under them. */
  const typing = useRef(false);
  const hasReachedMax = value.length >= Constants.MAX_CONVO_STARTERS;
  const canAdd = !hasReachedMax && draft.trim() !== '';
  const addLabel = hasReachedMax ? localize('com_ui_max_starters_reached') : localize('com_ui_add');

  /** `stay` keeps whoever is typing on the line, for the next one. */
  const addStarter = (stay = true) => {
    if (!canAdd) {
      return;
    }
    onChange([...value, draft.trim()]);
    setDraft('');
    if (page && stay) {
      entry.current?.focus();
    }
  };

  /* On a page the line looks like the starters before it, so what is left on it is one too. */
  const leaveLine = useAfterPress(() => addStarter(false));

  /* A page drops the line once every starter is in use. Whoever typed on it goes on in the
     starter it became. */
  useLayoutEffect(() => {
    if (page && typing.current && hasReachedMax) {
      typing.current = false;
      last.current?.focus();
    }
  }, [hasReachedMax, page]);

  let placeholder = localize('com_ui_conversation_starters_placeholder');
  if (hasReachedMax) {
    placeholder = localize('com_ui_max_starters_reached');
  } else if (page) {
    placeholder = localize('com_agents_starters_add');
  }

  /** Room in the field for the action seated in it, which a phone draws larger. */
  const inputClass = page ? 'h-9 w-full' : 'h-9 flex-1';
  const inputVariant = page ? 'seated' : 'default';
  const actionSize = page ? 'icon-xs' : 'icon-sm';

  const line = (
    <Row
      key="new"
      leading
      page={page}
      onLeave={leaveLine}
      input={
        <Input
          ref={entry}
          id="conversation-starters"
          aria-label={page ? localize('com_ui_conversation_starters') : undefined}
          value={draft}
          disabled={hasReachedMax}
          variant={page ? 'seated-new' : 'default'}
          className={inputClass}
          type="text"
          placeholder={placeholder}
          onFocus={() => {
            typing.current = true;
          }}
          onBlur={() => {
            typing.current = false;
          }}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== 'Enter') {
              return;
            }
            /** Enter also commits an IME candidate; Safari reports it only through keyCode 229 */
            if (e.nativeEvent.isComposing || e.keyCode === 229) {
              return;
            }
            /** Enter would otherwise submit the whole agent form */
            e.preventDefault();
            addStarter();
          }}
        />
      }
      action={
        <TooltipAnchor
          side="top"
          description={addLabel}
          render={
            <Button
              type="button"
              variant="ghost"
              size={actionSize}
              aria-label={addLabel}
              onClick={() => addStarter()}
              disabled={!canAdd}
            >
              <Plus className="size-4" aria-hidden="true" />
            </Button>
          }
        />
      }
    />
  );
  const rows = value.map((starter, index) => {
    const deleteLabel = `${localize('com_ui_delete')}: ${starter}`;
    return (
      <Row
        key={index}
        page={page}
        input={
          <Input
            ref={index === value.length - 1 ? last : undefined}
            value={starter}
            variant={inputVariant}
            className={inputClass}
            type="text"
            aria-label={`${localize('com_ui_conversation_starters')} ${index + 1}`}
            onChange={(e) => {
              const next = [...value];
              next[index] = e.target.value;
              onChange(next);
            }}
          />
        }
        action={
          <TooltipAnchor
            side="top"
            description={localize('com_ui_delete')}
            render={
              <Button
                type="button"
                variant="ghost"
                size={actionSize}
                aria-label={deleteLabel}
                onClick={() => onChange(value.filter((_, i) => i !== index))}
              >
                <X className="size-4" aria-hidden="true" />
              </Button>
            }
          />
        }
      />
    );
  });

  if (page) {
    return (
      <div className="grid gap-2 @lg:grid-cols-2">
        {rows}
        {!hasReachedMax && line}
      </div>
    );
  }
  return (
    <div className="space-y-2">
      {line}
      {rows}
    </div>
  );
}

export default function Starters() {
  const localize = useLocalize();
  const id = useId();
  const workspace = useWorkspace();
  const Heading = useContext(HeadingContext);
  const { control } = useFormContext<AgentForm>();
  const saved = useWatch({ control, name: 'conversation_starters' });
  const fields = (
    <Controller
      name="conversation_starter_draft"
      control={control}
      render={({ field: draftField }) => (
        <Controller
          name="conversation_starters"
          control={control}
          render={({ field }) => (
            <StartersField
              page={workspace}
              value={field.value ?? []}
              onChange={field.onChange}
              draft={draftField.value ?? ''}
              setDraft={draftField.onChange}
            />
          )}
        />
      )}
    />
  );

  if (workspace) {
    /** The count of the starters in use keeps its width and its one line; the title gives
     *  way first. */
    return (
      <div
        role="group"
        aria-labelledby={id}
        className="@container flex flex-col gap-2"
        data-agent-starters=""
      >
        <div className="flex min-h-8 items-center gap-2">
          <Heading id={id} className={cn(headingClass, 'min-w-0 flex-1 wrap-anywhere')}>
            {localize('com_ui_conversation_starters')}
          </Heading>
          <span
            className="text-text-secondary shrink-0 text-xs whitespace-nowrap tabular-nums"
            data-testid="starters-count"
          >
            {localize('com_agents_editor_count', {
              0: saved?.length ?? 0,
              1: Constants.MAX_CONVO_STARTERS,
            })}
          </span>
        </div>
        {fields}
      </div>
    );
  }

  /** The draft is form state rather than component state: it survives switching to the
   *  Model or Advanced panel, and the reset that loads another agent clears it. */
  return (
    <div className="mb-3 flex flex-col">
      <Label variant="section" className="mb-1 block" htmlFor="conversation-starters">
        {localize('com_ui_conversation_starters')}
      </Label>
      {fields}
    </div>
  );
}
