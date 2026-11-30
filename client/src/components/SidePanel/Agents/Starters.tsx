import { Plus, X } from 'lucide-react';
import { Constants } from 'librechat-data-provider';
import { Controller, useFormContext, useWatch } from 'react-hook-form';
import { Input, Label, Button, TooltipAnchor } from '@librechat/client';
import type { ReactNode } from 'react';
import type { AgentForm } from '~/common';
import { useWorkspace } from '~/components/Workspace/presentation';
import { useLocalize } from '~/hooks';

/** One starter, or the line a new one is typed on. A panel keeps the action beside the
 *  field; a page seats it inside, so the line reads as one control and an empty line
 *  and a filled one have the same anatomy. */
function Row({ page, input, action }: { page: boolean; input: ReactNode; action: ReactNode }) {
  if (!page) {
    return (
      <div className="flex items-center gap-1">
        {input}
        {action}
      </div>
    );
  }
  return (
    <div className="relative">
      {input}
      <div className="pointer-events-none absolute inset-y-0 inset-e-1 flex items-center [&_button]:pointer-events-auto">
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
  const hasReachedMax = value.length >= Constants.MAX_CONVO_STARTERS;
  const canAdd = !hasReachedMax && draft.trim() !== '';
  const addLabel = hasReachedMax
    ? localize('com_assistants_max_starters_reached')
    : localize('com_ui_add');

  const addStarter = () => {
    if (!canAdd) {
      return;
    }
    onChange([...value, draft.trim()]);
    setDraft('');
  };

  /** Room at the end of the field for the action seated in it, which a phone draws larger. */
  const inputClass = page ? 'h-9 w-full' : 'h-9 flex-1';
  const inputVariant = page ? 'seated' : 'default';
  const actionSize = page ? 'icon-xs' : 'icon-sm';

  return (
    <div className="space-y-2">
      <Row
        page={page}
        input={
          <Input
            id="conversation-starters"
            value={draft}
            disabled={hasReachedMax}
            variant={inputVariant}
            className={inputClass}
            type="text"
            placeholder={
              hasReachedMax
                ? localize('com_assistants_max_starters_reached')
                : localize('com_assistants_conversation_starters_placeholder')
            }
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
                onClick={addStarter}
                disabled={!canAdd}
              >
                <Plus className="size-4" aria-hidden="true" />
              </Button>
            }
          />
        }
      />
      {value.map((starter, index) => {
        const deleteLabel = `${localize('com_ui_delete')}: ${starter}`;
        return (
          <Row
            key={index}
            page={page}
            input={
              <Input
                value={starter}
                variant={inputVariant}
                className={inputClass}
                type="text"
                aria-label={`${localize('com_assistants_conversation_starters')} ${index + 1}`}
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
      })}
    </div>
  );
}

export default function Starters() {
  const localize = useLocalize();
  const workspace = useWorkspace();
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
    /** A field of the section it sits in, labeled like the fields around it, with how
     *  many of the allowed starters are in use at the end of its label line. The count
     *  keeps its width and its one line; the label gives way first. */
    return (
      <div className="mb-4 flex flex-col gap-1" data-agent-starters="">
        <div className="flex min-h-6 items-center gap-2">
          <Label
            htmlFor="conversation-starters"
            className="min-w-0 flex-1 truncate text-sm font-medium"
          >
            {localize('com_assistants_conversation_starters')}
          </Label>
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
        {localize('com_assistants_conversation_starters')}
      </Label>
      {fields}
    </div>
  );
}
