import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useCreateAgentApiKeyMutation } from 'librechat-data-provider/react-query';
import {
  cn,
  Button,
  OGDialogFooter,
  Checkbox,
  Input,
  Label,
  Radio,
  Spinner,
  useToastContext,
} from '@librechat/client';
import type { TAgentApiKeyCreateResponse } from 'librechat-data-provider';
import type { FormEvent } from 'react';
import { computeExpiresAt, formatDate, DEFAULT_EXPIRY, EXPIRY_OPTIONS } from './utils';
import { useLocalize } from '~/hooks';

type CreateProps = {
  onCreated: (result: TAgentApiKeyCreateResponse) => void;
  onCancel: () => void;
};

export default function Create({ onCreated, onCancel }: CreateProps) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? i18n.language;
  const { showToast } = useToastContext();
  const [name, setName] = useState('');
  const [nameError, setNameError] = useState(false);
  const [expiry, setExpiry] = useState(DEFAULT_EXPIRY);
  const [mcpStrict, setMCPStrict] = useState(false);
  const [ownChatsOnly, setOwnChatsOnly] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const createMutation = useCreateAgentApiKeyMutation();

  const expiresAt = computeExpiresAt(expiry);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (createMutation.isLoading) {
      return;
    }
    if (!name.trim()) {
      setNameError(true);
      inputRef.current?.focus();
      return;
    }
    try {
      const result = await createMutation.mutateAsync({
        name: name.trim(),
        expiresAt: computeExpiresAt(expiry),
        // Unchecked leaves the choice to the deployment's default.
        ...(mcpStrict && { mcpStrict: true }),
        ...(ownChatsOnly && { ownChatsOnly: true }),
      });
      onCreated(result);
    } catch {
      showToast({ message: localize('com_ui_api_key_create_error'), status: 'error' });
    }
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-5">
      <div className="space-y-2">
        <Label variant="field" htmlFor="api-key-name">
          {localize('com_ui_api_key_name')}
        </Label>
        <Input
          id="api-key-name"
          ref={inputRef}
          value={name}
          maxLength={100}
          aria-invalid={nameError}
          aria-describedby={nameError ? 'api-key-name-error' : undefined}
          onChange={(e) => {
            setName(e.target.value);
            if (nameError) {
              setNameError(false);
            }
          }}
          placeholder={localize('com_ui_api_key_name_placeholder')}
        />
        {nameError && (
          <p id="api-key-name-error" role="alert" className="text-text-destructive text-xs">
            {localize('com_ui_api_key_name_required')}
          </p>
        )}
      </div>
      <div className="space-y-2">
        <Label variant="field" id="api-key-expiry-label">
          {localize('com_ui_api_key_expiration')}
        </Label>
        <Radio
          fullWidth
          wrap
          value={expiry}
          onChange={setExpiry}
          aria-labelledby="api-key-expiry-label"
          options={EXPIRY_OPTIONS.map(({ value, labelKey }) => ({
            value,
            label: localize(labelKey),
          }))}
        />
        <p className="text-text-secondary text-xs">
          {expiresAt == null
            ? localize('com_ui_api_key_no_expiration')
            : localize('com_ui_api_key_expires_on', { 0: formatDate(expiresAt, locale) })}
        </p>
      </div>
      <div className="flex items-start gap-2">
        <Checkbox
          id="api-key-mcp-strict"
          checked={mcpStrict}
          aria-labelledby="api-key-mcp-strict-label"
          aria-describedby="api-key-mcp-strict-note"
          onCheckedChange={(checked) => setMCPStrict(checked === true)}
        />
        <div className="space-y-1">
          <Label
            id="api-key-mcp-strict-label"
            htmlFor="api-key-mcp-strict"
            className="text-sm font-medium"
          >
            {localize('com_ui_api_key_mcp_strict')}
          </Label>
          <p id="api-key-mcp-strict-note" className="text-text-secondary text-xs">
            {localize('com_ui_api_key_mcp_strict_note')}
          </p>
        </div>
      </div>
      <div className="flex items-start gap-2">
        <Checkbox
          id="api-key-own-chats"
          checked={ownChatsOnly}
          aria-labelledby="api-key-own-chats-label"
          aria-describedby="api-key-own-chats-note"
          onCheckedChange={(checked) => setOwnChatsOnly(checked === true)}
        />
        <div className="space-y-1">
          <Label
            id="api-key-own-chats-label"
            htmlFor="api-key-own-chats"
            className="text-sm font-medium"
          >
            {localize('com_ui_api_key_own_chats')}
          </Label>
          <p id="api-key-own-chats-note" className="text-text-secondary text-xs">
            {localize('com_ui_api_key_own_chats_note')}
          </p>
        </div>
      </div>
      <OGDialogFooter>
        <Button
          type="button"
          variant="outline"
          onClick={onCancel}
          disabled={createMutation.isLoading}
        >
          {localize('com_ui_cancel')}
        </Button>
        <Button
          type="submit"
          variant="submit"
          disabled={createMutation.isLoading || !name.trim()}
          aria-busy={createMutation.isLoading}
          aria-label={localize('com_ui_create')}
        >
          <span className="inline-grid place-items-center">
            <span
              aria-hidden={createMutation.isLoading || undefined}
              className={cn('col-start-1 row-start-1', createMutation.isLoading && 'opacity-0')}
            >
              {localize('com_ui_create')}
            </span>
            {createMutation.isLoading && (
              <Spinner size={16} className="col-start-1 row-start-1 size-4" />
            )}
          </span>
        </Button>
      </OGDialogFooter>
    </form>
  );
}
