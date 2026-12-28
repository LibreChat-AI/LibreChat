import { useEffect, useId, useRef, useState } from 'react';
import { KeyRound, SquareTerminal } from 'lucide-react';
import {
  Alert,
  Button,
  FieldMessage,
  Input,
  Label,
  SecretInput,
  Switch,
  TextareaAutosize,
  useToastContext,
} from '@librechat/client';
import type { AgentSecret, AgentSecretsResponse, AgentSecretTool } from 'librechat-data-provider';
import type { RefObject } from 'react';
import type { Uses } from './uses';
import { REFUSAL_TEXT, useSavedLine, useToolName } from './text';
import { useAuthContext, useLocalize } from '~/hooks';
import { useSaveAgentSecret } from '~/data-provider';
import { MAX_HOSTS, toHost } from './host';
import { findUse, widens } from './uses';
import Audience from './Audience';
import { Glyph } from './parts';
import Hosts from './Hosts';
import Shell from './Shell';

type Field = 'name' | 'value' | 'hosts' | 'note' | 'form';

const FIELD_OF = {
  invalid_name: 'name',
  name_taken: 'name',
  invalid_value: 'value',
  value_needed: 'value',
  values_too_long: 'value',
  invalid_hosts: 'hosts',
  hosts_needed: 'hosts',
  note_too_long: 'note',
} as const;

/** As variables are named: capitals, digits and underscores. */
const toName = (text: string) => text.toUpperCase().replace(/[\s-]+/g, '_');

/**
 * Adds a secret, or changes one. A saved value is never shown; it stays unless another one is
 * entered. To send it to more hosts, or to let more tools use it, only the person who saved it can
 * leave it as it is.
 */
export default function Editor({
  agentId,
  secret,
  uses: asked,
  tools,
  audience,
  maxNoteLength,
  triggerRef,
  onClose,
}: {
  agentId: string;
  /** The one to change. Without it, one is added. */
  secret?: AgentSecret;
  /** Who is to use it, where that was chosen outside and needs the value first. */
  uses?: Uses;
  tools: AgentSecretTool[];
  audience: AgentSecretsResponse['audience'];
  maxNoteLength: number;
  triggerRef: RefObject<HTMLElement | null>;
  onClose: () => void;
}) {
  const id = useId();
  const localize = useLocalize();
  const savedLine = useSavedLine();
  const toolName = useToolName();
  const { user } = useAuthContext();
  const { showToast } = useToastContext();
  const save = useSaveAgentSecret();
  const hostRef = useRef<HTMLInputElement>(null);
  const valueRef = useRef<HTMLInputElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(secret?.name ?? '');
  const [value, setValue] = useState('');
  const [note, setNote] = useState(secret?.note ?? '');
  const [hosts, setHosts] = useState(secret?.hosts ?? []);
  const [host, setHost] = useState('');
  const [coding, setCoding] = useState(asked?.coding ?? secret?.uses.coding ?? true);
  const [replacing, setReplacing] = useState(false);
  const [error, setError] = useState<{ field: Field; text: string } | null>(null);

  /** The button that was pressed gives way to the field. */
  useEffect(() => {
    if (replacing) valueRef.current?.focus();
  }, [replacing]);

  const isMine = secret?.setBy != null && secret.setBy.id === user?.id;
  const addsHost = secret != null && hosts.some((item) => !secret.hosts.includes(item));
  const uses: Uses = { ...asked, coding };
  const addsUse = secret != null && widens(secret, uses);
  const asksAgain = secret?.saved === true && !isMine && (addsHost || addsUse);
  /** The tool that was chosen outside, or the coding tools. */
  const added = asked?.fields?.find((place) => secret != null && findUse(secret, place) == null);
  const renewed = asked?.fields?.find(({ renew }) => renew);
  const addedTool = tools.find(({ tool }) => tool === (added ?? renewed)?.tool);
  const needsValue = secret?.saved !== true || asksAgain;
  const messageOf = (field: Field) => (error?.field === field ? error.text : null);
  const clear = (field: Field) =>
    setError((current) => (current?.field === field ? null : current));

  /** The hosts with the one being typed, or `null` where that one cannot be allowed. */
  const readHosts = (): string[] | null => {
    const typed = host.split(/[\s,]+/).filter(Boolean);
    const read = typed.map(toHost);
    const all = [...new Set([...hosts, ...read.flatMap((item) => item ?? [])])];
    const problem = read.includes(null)
      ? localize('com_ui_secret_error_host')
      : localize('com_ui_secret_error_hosts_limit', { 0: MAX_HOSTS });
    if (read.includes(null) || all.length > MAX_HOSTS) {
      setError({ field: 'hosts', text: problem });
      hostRef.current?.focus();
      return null;
    }
    clear('hosts');
    setHosts(all);
    setHost('');
    return all;
  };

  const submit = () => {
    const allowed = readHosts();
    if (allowed == null) return;
    if (coding && allowed.length === 0) {
      setError({ field: 'hosts', text: localize('com_ui_secret_error_host_needed') });
      hostRef.current?.focus();
      return;
    }
    /** A host that was only typed so far can be the one that needs the value again. */
    const typedMore = secret != null && allowed.some((item) => !secret.hosts.includes(item));
    if (value === '' && (needsValue || (typedMore && !isMine))) {
      setError({ field: 'value', text: localize('com_ui_secret_error_value_needed') });
      return;
    }
    save.mutate(
      {
        agentId,
        name,
        hosts: allowed,
        uses,
        ...(note.trim() && { note: note.trim() }),
        ...(value !== '' && { value }),
        create: secret == null,
      },
      {
        onSuccess: () => {
          showToast({ message: localize('com_ui_secret_saved', { 0: name }), status: 'success' });
          onClose();
        },
        onError: ({ code }) => {
          const field = code in FIELD_OF ? FIELD_OF[code as keyof typeof FIELD_OF] : 'form';
          setError({ field, text: localize(REFUSAL_TEXT[code]) });
          if (field === 'value') setReplacing(true);
          const target = { name: nameRef, value: valueRef, hosts: hostRef }[field as 'name'];
          target?.current?.focus();
        },
      },
    );
  };

  const showsValue = needsValue || replacing;
  const by = secret?.setBy?.name ?? localize('com_ui_secret_someone');
  return (
    <Shell
      title={localize(secret == null ? 'com_ui_secret_add' : 'com_ui_secret_edit')}
      detail={localize('com_ui_secret_unseen')}
      saving={save.isLoading}
      canSave={name !== '' && (!needsValue || value !== '')}
      firstRef={secret == null ? nameRef : valueRef}
      triggerRef={triggerRef}
      onClose={onClose}
      onSave={submit}
    >
      {error?.field === 'form' && <Alert variant="error">{error.text}</Alert>}
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${id}-name`} variant="field" className="w-auto">
          {localize('com_ui_name')}
        </Label>
        <Input
          id={`${id}-name`}
          ref={nameRef}
          value={name}
          maxLength={64}
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          variant="code"
          readOnly={secret != null}
          placeholder={secret == null ? 'API_TOKEN' : undefined}
          aria-invalid={error?.field === 'name'}
          aria-describedby={`${id}-name-note`}
          onChange={(event) => {
            setName(toName(event.target.value));
            clear('name');
          }}
        />
        <FieldMessage
          id={`${id}-name-note`}
          message={messageOf('name')}
          hint={localize('com_ui_secret_used_as', { 0: name || 'API_TOKEN' })}
        />
      </div>
      {asksAgain && (
        <Alert variant="warning">
          {addsHost
            ? localize('com_ui_secret_again_host', { 0: by })
            : localize('com_ui_secret_again_tool', {
                0: by,
                1: addedTool ? toolName(addedTool) : localize('com_ui_secret_coding'),
              })}
        </Alert>
      )}
      {showsValue ? (
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={`${id}-value`} variant="field" className="w-auto">
            {localize('com_ui_value')}
          </Label>
          <SecretInput
            id={`${id}-value`}
            ref={valueRef}
            value={value}
            maxLength={8192}
            aria-invalid={error?.field === 'value'}
            aria-describedby={`${id}-value-note`}
            onChange={(event) => {
              setValue(event.target.value);
              clear('value');
            }}
          />
          <FieldMessage
            id={`${id}-value-note`}
            message={messageOf('value')}
            hint={localize(needsValue ? 'com_ui_secret_value_hint' : 'com_ui_secret_keep')}
          />
        </div>
      ) : (
        secret != null && (
          <div className="border-border-light bg-surface-secondary flex items-center gap-3 rounded-xl border px-3 py-2.5">
            <KeyRound className="text-status-success size-4 shrink-0" aria-hidden="true" />
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-medium">{localize('com_ui_secret_there')}</span>
              <span className="text-text-secondary block text-xs">
                {localize('com_ui_secret_hidden', { 0: savedLine(secret) })}
              </span>
            </span>
            <Button type="button" variant="quiet" size="xs" onClick={() => setReplacing(true)}>
              {localize('com_ui_secret_replace')}
            </Button>
          </div>
        )
      )}
      <div className="border-border-light flex flex-col gap-2 rounded-xl border p-3">
        <div className="flex items-center gap-2.5">
          <Glyph icon={SquareTerminal} />
          <span className="min-w-0 flex-1">
            <span id={`${id}-coding`} className="block text-sm font-medium">
              {localize('com_ui_secret_coding')}
            </span>
            <span className="text-text-secondary block text-xs">
              {localize('com_ui_secret_coding_info')}
            </span>
          </span>
          <Switch
            aria-labelledby={`${id}-coding`}
            checked={coding}
            onCheckedChange={(on) => {
              setCoding(on);
              clear('hosts');
            }}
          />
        </div>
        <Hosts
          hosts={hosts}
          text={host}
          error={messageOf('hosts')}
          inputRef={hostRef}
          onText={(text) => {
            setHost(text);
            clear('hosts');
          }}
          onAdd={readHosts}
          onRemove={(removed) => {
            setHosts(hosts.filter((item) => item !== removed));
            hostRef.current?.focus();
          }}
        />
      </div>
      {maxNoteLength > 0 && (
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={`${id}-note`} variant="field" className="w-auto">
            {localize('com_ui_secret_note')}
          </Label>
          <TextareaAutosize
            variant="field"
            className="resize-none"
            id={`${id}-note`}
            value={note}
            minRows={2}
            maxRows={6}
            maxLength={maxNoteLength}
            aria-label={localize('com_ui_secret_note')}
            aria-invalid={error?.field === 'note'}
            aria-describedby={`${id}-note-note`}
            onChange={(event) => {
              setNote(event.target.value);
              clear('note');
            }}
          />
          <FieldMessage
            id={`${id}-note-note`}
            lines={2}
            message={messageOf('note')}
            hint={localize('com_ui_secret_note_hint')}
          />
        </div>
      )}
      {secret == null && (
        <p className="text-text-secondary text-xs">{localize('com_ui_secret_tools_off')}</p>
      )}
      <Audience audience={audience} />
    </Shell>
  );
}
