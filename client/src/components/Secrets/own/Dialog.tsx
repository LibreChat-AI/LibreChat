import { useId, useRef, useState } from 'react';
import { KeyRound, StickyNote, Users } from 'lucide-react';
import { Alert, FieldMessage, Label, SecretInput, useToastContext } from '@librechat/client';
import type { OwnAgentSecret } from 'librechat-data-provider';
import type { RefObject } from 'react';
import { useSaveOwnAgentSecret } from '~/data-provider';
import { REFUSAL_TEXT } from '../text';
import { useLocalize } from '~/hooks';
import { Name, Note } from '../parts';
import Shell from '../Shell';

/** Where a person enters a value of their own for a secret of an agent. */
export default function Dialog({
  secret,
  triggerRef,
  onClose,
}: {
  secret: OwnAgentSecret;
  triggerRef: RefObject<HTMLElement | null>;
  onClose: () => void;
}) {
  const id = useId();
  const localize = useLocalize();
  const save = useSaveOwnAgentSecret();
  const { showToast } = useToastContext();
  const inputRef = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState('');
  const { agentId, name, note } = secret;
  const hosts = [...secret.hosts, ...(secret.newHosts ?? [])];
  const code = save.error?.code;
  const isAboutValue = code === 'invalid_value' || code === 'values_too_long';
  return (
    <Shell
      title={localize(secret.setAt ? 'com_ui_own_secret_replace' : 'com_ui_own_secret_add')}
      detail={localize('com_ui_own_secret_for', {
        0: secret.agentName ?? localize('com_ui_agent'),
      })}
      saving={save.isLoading}
      canSave={value !== ''}
      triggerRef={triggerRef}
      onClose={onClose}
      onSave={() =>
        save.mutate(
          { agentId, name, value, hosts },
          {
            onSuccess: () => {
              showToast({
                message: localize('com_ui_own_secret_saved', { 0: name }),
                status: 'success',
              });
              onClose();
            },
            onError: () => inputRef.current?.focus(),
          },
        )
      }
    >
      {code != null && !isAboutValue && (
        <Alert variant="error">{localize(REFUSAL_TEXT[code])}</Alert>
      )}
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${id}-value`} variant="field" className="w-auto">
          <Name>{name}</Name>
        </Label>
        <SecretInput
          id={`${id}-value`}
          ref={inputRef}
          value={value}
          maxLength={8192}
          aria-invalid={isAboutValue}
          aria-describedby={`${id}-note`}
          onChange={(event) => {
            setValue(event.target.value);
            if (save.isError) save.reset();
          }}
        />
        <FieldMessage
          id={`${id}-note`}
          message={isAboutValue ? localize(REFUSAL_TEXT[code]) : null}
          hint={localize('com_ui_secret_unseen')}
        />
      </div>
      <div className="flex flex-col gap-1.5">
        {note && (
          <Note icon={StickyNote}>
            <span className="sr-only">{localize('com_ui_own_secret_note')} </span>
            <span className="whitespace-pre-wrap">{note}</span>
          </Note>
        )}
        <Note icon={KeyRound}>{localize('com_ui_secret_sent_to', { 0: hosts.join(', ') })}</Note>
        <Note icon={Users}>{localize('com_ui_own_secret_private')}</Note>
      </div>
    </Shell>
  );
}
