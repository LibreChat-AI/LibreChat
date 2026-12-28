import { useId } from 'react';
import { Button, Chip, FieldMessage, Input, Label } from '@librechat/client';
import type { Ref } from 'react';
import { useLocalize } from '~/hooks';

/** The hosts a value may be sent to. Commas, spaces and Enter add the one being typed. */
export default function Hosts({
  hosts,
  text,
  error,
  inputRef,
  onText,
  onAdd,
  onRemove,
}: {
  hosts: string[];
  text: string;
  error: string | null;
  inputRef: Ref<HTMLInputElement>;
  onText: (text: string) => void;
  onAdd: () => void;
  onRemove: (host: string) => void;
}) {
  const localize = useLocalize();
  const id = useId();
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id} variant="field" className="w-auto">
        {localize('com_ui_secret_hosts')}
      </Label>
      {hosts.length > 0 && (
        <ul className="flex flex-wrap gap-1.5">
          {hosts.map((host) => (
            <li key={host} className="flex max-w-full">
              <Chip
                tone="outline"
                removeLabel={localize('com_ui_secret_host_remove', { 0: host })}
                onRemove={() => onRemove(host)}
              >
                {host}
              </Chip>
            </li>
          ))}
        </ul>
      )}
      <div className="flex gap-2">
        <Input
          id={id}
          ref={inputRef}
          value={text}
          inputMode="url"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          className="min-w-0 flex-1"
          placeholder={localize('com_ui_secret_host_placeholder')}
          aria-invalid={error != null}
          aria-describedby={`${id}-note`}
          onChange={(event) => onText(event.target.value)}
          onKeyDown={(event) => {
            const adds = event.key === 'Enter' || event.key === ',' || event.key === ' ';
            if (!adds || text.trim() === '') return;
            event.preventDefault();
            onAdd();
          }}
        />
        <Button type="button" variant="outline" disabled={text.trim() === ''} onClick={onAdd}>
          {localize('com_ui_add')}
        </Button>
      </div>
      <FieldMessage
        id={`${id}-note`}
        lines={2}
        message={error}
        hint={localize('com_ui_secret_hosts_hint')}
      />
    </div>
  );
}
