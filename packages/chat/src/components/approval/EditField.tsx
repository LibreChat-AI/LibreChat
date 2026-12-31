import { useId, useMemo } from 'react';
import { TextareaAutosize, useLocalize } from '@librechat/client';
import type { ReactElement } from 'react';
import type { OneClickDecision } from './useDecision';
import { hiddenCharacters } from '../../core/parts/approval';
import useFieldKeys from './keys';

/** Names the characters a reader cannot see, which could make a call do something else than it
 *  seems to. */
export function Hidden({ characters }: { characters: string[] }): ReactElement {
  const localize = useLocalize();
  return (
    <p className="text-text-warning text-xs">
      {localize('com_ui_approval_hidden_characters', { 0: characters.join(', ') })}
    </p>
  );
}

/**
 * The call as it will be sent, changed where it is read. The field takes the place of the command,
 * with the same room above it as below.
 */
export default function EditField({ decision }: { decision: OneClickDecision }): ReactElement {
  const localize = useLocalize();
  const noteId = useId();
  const { complete, isCommand, locked, send, text, type } = decision;
  const hidden = useMemo(() => hiddenCharacters(text), [text]);
  const { onEditKeyDown } = useFieldKeys((repeat) => {
    if (!repeat) send();
  });
  return (
    <div className="-mb-1 flex flex-col gap-1">
      <div className="flex font-mono">
        <TextareaAutosize
          value={text}
          disabled={locked}
          onChange={(event) => type(event.target.value)}
          onKeyDown={onEditKeyDown}
          minRows={1}
          maxRows={10}
          variant="field-code"
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          dir="ltr"
          className="resize-none"
          aria-label={localize(isCommand ? 'com_ui_edit_command' : 'com_ui_edit_input')}
          aria-invalid={!complete}
          aria-describedby={complete ? undefined : noteId}
          data-decision-field=""
        />
      </div>
      {!complete && (
        <span id={noteId} className="text-text-warning text-xs">
          {localize(isCommand ? 'com_ui_edit_command_empty' : 'com_ui_invalid_json')}
        </span>
      )}
      {hidden.length > 0 && <Hidden characters={hidden} />}
    </div>
  );
}
