import React, { useMemo, useState, useEffect } from 'react';
import { useForm, Controller } from 'react-hook-form';
import { Label, Input, Button, SecretInput } from '@librechat/client';
import type { Control, FieldErrors } from 'react-hook-form';
import {
  CONFIG_HTML_INLINE_TAGS,
  CONFIG_HTML_CLASS_ATTR,
  createConfigHtmlSanitizer,
} from '~/utils/configHtml';
import { useMCPAuthValuesQuery } from '~/data-provider/Tools/queries';
import Revoke from '~/components/MCP/Revoke';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

export interface CustomUserVarConfig {
  title: string;
  description?: string;
  /** Whether the field holds a secret and should be masked (defaults to masked when omitted). */
  sensitive?: boolean;
  /** Whether the server also works while this is unset. */
  optional?: boolean;
}

interface CustomUserVarsSectionProps {
  serverName: string;
  fields: Record<string, CustomUserVarConfig>;
  /** Receives only the changed fields: a string replaces the stored value, `null` clears it. */
  onSave: (authData: Record<string, string | null>) => void;
  onRevoke: () => void;
  isSubmitting?: boolean;
}
interface AuthFieldProps {
  name: string;
  config: CustomUserVarConfig;
  hasValue: boolean;
  /** The saved value is marked to be cleared on the next save. */
  clearing: boolean;
  onClear: () => void;
  onUndo: () => void;
  control: Control<Record<string, string>>;
  errors: FieldErrors<Record<string, string>>;
  autoFocus?: boolean;
}

function AuthField({
  name,
  config,
  hasValue,
  clearing,
  onClear,
  onUndo,
  control,
  errors,
  autoFocus,
}: AuthFieldProps) {
  const localize = useLocalize();
  const filled = hasValue && !clearing;
  let statusText = localize(filled ? 'com_ui_set' : 'com_ui_unset');
  if (clearing) {
    statusText = localize('com_ui_mcp_var_clearing');
  }
  const sanitize = useMemo(
    () =>
      createConfigHtmlSanitizer({
        allowedTags: CONFIG_HTML_INLINE_TAGS,
        allowedAttr: CONFIG_HTML_CLASS_ATTR,
      }),
    [],
  );

  const sanitizedDescription = useMemo(() => {
    return sanitize(config.description);
  }, [config.description, sanitize]);

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <Label htmlFor={name} className="text-sm font-medium">
          {config.title}{' '}
          {config.optional === true && (
            <>
              <span className="text-text-secondary font-normal">
                {localize('com_ui_optional')}
              </span>{' '}
            </>
          )}
          <span className="sr-only">({statusText})</span>
        </Label>
        <div className="flex items-center gap-2">
          {hasValue && (
            <Button
              type="button"
              variant="text-action"
              size="bare-xs"
              aria-label={localize(
                clearing ? 'com_ui_mcp_undo_clear_var' : 'com_ui_mcp_clear_var',
                {
                  0: config.title,
                },
              )}
              onClick={clearing ? onUndo : onClear}
            >
              {localize(clearing ? 'com_ui_undo' : 'com_ui_clear')}
            </Button>
          )}
          <div
            aria-hidden="true"
            className="border-border-light text-text-secondary flex min-w-fit items-center gap-2 rounded-full border px-2 py-0.5 text-xs font-medium whitespace-nowrap"
          >
            <div
              className={cn(
                'h-1.5 w-1.5 rounded-full',
                filled ? 'bg-status-success' : 'border-border-medium border',
              )}
            />
            <span>{statusText}</span>
          </div>
        </div>
      </div>
      <Controller
        name={name}
        control={control}
        defaultValue=""
        render={({ field }) => {
          let placeholder = localize('com_ui_mcp_enter_var', { 0: config.title });
          if (clearing) {
            placeholder = localize('com_ui_mcp_var_cleared_on_save');
          } else if (hasValue) {
            placeholder = localize('com_ui_mcp_var_saved');
          }
          const className = 'w-full rounded px-2 py-1 sm:text-sm';
          // Prevent autofill: browser DOM mutations bypass React's synthetic
          // onChange, silently emptying react-hook-form state on submit.
          const sharedProps = {
            id: name,
            'data-lpignore': 'true',
            'data-1p-ignore': 'true',
            /* autoFocus is generally disorienting, but here the required field is navigated to
             * anyway, and the section emulates a modal opening where users expect focus to shift. */
            autoFocus,
            ...field,
            disabled: clearing,
            placeholder,
            className,
          };
          if (config.sensitive === false) {
            return <Input {...sharedProps} type="text" autoComplete="off" />;
          }
          return <SecretInput {...sharedProps} autoComplete="new-password" controlsOnHover />;
        }}
      />
      {sanitizedDescription && (
        <p
          className="text-text-secondary [&_a]:text-link text-xs [&_a]:hover:underline"
          dangerouslySetInnerHTML={{ __html: sanitizedDescription }}
        />
      )}
      {errors[name] && <p className="text-text-destructive text-xs">{errors[name]?.message}</p>}
    </div>
  );
}

export default function CustomUserVarsSection({
  fields,
  onSave,
  onRevoke,
  serverName,
  isSubmitting = false,
}: CustomUserVarsSectionProps) {
  const localize = useLocalize();
  const [clearing, setClearing] = useState<Record<string, boolean>>({});

  const { data: authValuesData } = useMCPAuthValuesQuery(serverName, {
    enabled: !!serverName,
  });
  const flags = authValuesData?.authValueFlags;

  /** A pending clear lasts until the saved value is gone. The flags refetch only after a
   *  successful save, so a failed one keeps the clear for the next attempt. */
  useEffect(() => {
    setClearing((previous) => {
      const kept = Object.keys(previous).filter((key) => previous[key] && flags?.[key] === true);
      if (kept.length === Object.keys(previous).length) {
        return previous;
      }
      return Object.fromEntries(kept.map((key) => [key, true]));
    });
  }, [flags]);

  const {
    reset,
    control,
    setValue,
    handleSubmit,
    formState: { errors },
  } = useForm<Record<string, string>>({
    defaultValues: useMemo(() => {
      const initial: Record<string, string> = {};
      Object.keys(fields).forEach((key) => {
        initial[key] = '';
      });
      return initial;
    }, [fields]),
  });

  /** Empty fields keep their saved value; only typed values and marked clears are sent. */
  const onFormSubmit = (data: Record<string, string>) => {
    const changes: Record<string, string | null> = {};
    for (const key of Object.keys(fields)) {
      const value = data[key];
      if (value) {
        changes[key] = value;
      } else if (clearing[key] === true && flags?.[key] === true) {
        changes[key] = null;
      }
    }
    onSave(changes);
  };

  const markClearing = (key: string, value: boolean) => {
    if (value) {
      setValue(key, '');
    }
    setClearing((previous) => ({ ...previous, [key]: value }));
  };

  const handleRevokeClick = () => {
    onRevoke();
    reset();
  };

  if (!fields || Object.keys(fields).length === 0) {
    return null;
  }

  return (
    <div className="flex-1 space-y-4">
      <form onSubmit={handleSubmit(onFormSubmit)} className="space-y-4">
        {Object.entries(fields).map(([key, config], index) => {
          const hasValue = flags?.[key] || false;
          const isClearing = hasValue && clearing[key] === true;

          return (
            <AuthField
              key={key}
              name={key}
              config={config}
              hasValue={hasValue}
              clearing={isClearing}
              onClear={() => markClearing(key, true)}
              onUndo={() => markClearing(key, false)}
              control={control}
              errors={errors}
              // eslint-disable-next-line jsx-a11y/no-autofocus -- See AuthField autoFocus comment for more details
              autoFocus={index === 0}
            />
          );
        })}
      </form>

      <div className="flex justify-end gap-2">
        <Revoke serverName={serverName} kind="credentials" onConfirm={handleRevokeClick}>
          <Button type="button" variant="destructive-soft" disabled={isSubmitting}>
            {localize('com_ui_revoke')}
          </Button>
        </Revoke>
        <Button
          type="button"
          variant="submit"
          disabled={isSubmitting}
          onClick={handleSubmit(onFormSubmit)}
        >
          {isSubmitting ? localize('com_ui_saving') : localize('com_ui_save')}
        </Button>
      </div>
    </div>
  );
}
