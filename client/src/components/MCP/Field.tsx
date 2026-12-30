import { useMemo } from 'react';
import { Input, Label, Button, Skeleton, SecretInput } from '@librechat/client';
import type { MCPServersListResponse } from 'librechat-data-provider';
import {
  CONFIG_HTML_INLINE_TAGS,
  CONFIG_HTML_CLASS_ATTR,
  createConfigHtmlSanitizer,
} from '~/utils/configHtml';
import { useLocalize } from '~/hooks';

export type MCPField = NonNullable<MCPServersListResponse[string]['customUserVars']>[string];

const sanitize = createConfigHtmlSanitizer({
  allowedTags: CONFIG_HTML_INLINE_TAGS,
  allowedAttr: CONFIG_HTML_CLASS_ATTR,
});

interface FieldProps {
  id: string;
  field: MCPField;
  /** The text in the control: what was typed, else the saved value where it may be shown. */
  value: string;
  /** The value is masked, and a saved one shows as dots. */
  secret: boolean;
  saved: boolean;
  loading: boolean;
  disabled: boolean;
  /** The saved value goes away with the next save. */
  removing: boolean;
  missing: boolean;
  onChange: (value: string) => void;
  onRemove: (removing: boolean) => void;
}

/** One of the values a server asks each user for. */
export default function Field({
  id,
  field,
  value,
  secret,
  saved,
  loading,
  disabled,
  removing,
  missing,
  onChange,
  onRemove,
}: FieldProps) {
  const localize = useLocalize();
  const description = useMemo(() => sanitize(field.description), [field.description]);
  const describedBy = [missing && `${id}-error`, description && `${id}-description`]
    .filter(Boolean)
    .join(' ');
  const props = {
    id,
    className: 'h-10',
    value,
    disabled,
    'aria-invalid': missing || undefined,
    'aria-required': field.optional === true ? undefined : true,
    'aria-describedby': describedBy || undefined,
    /* Autofill changes the DOM without an event React sees, so the typed value would be lost. */
    'data-lpignore': 'true',
    'data-1p-ignore': 'true',
    onChange: (event: React.ChangeEvent<HTMLInputElement>) => onChange(event.target.value),
  };

  const renderControl = () => {
    if (loading) {
      return <Skeleton className="h-10 w-full" />;
    }
    if (removing) {
      return (
        <Input
          {...props}
          type="text"
          value=""
          disabled
          placeholder={localize('com_ui_mcp_var_removed_on_save')}
        />
      );
    }
    if (!secret) {
      return <Input {...props} type="text" autoComplete="off" />;
    }
    return (
      <SecretInput
        {...props}
        saved={saved}
        savedLabel={localize('com_ui_discord_credential_saved')}
        autoComplete="new-password"
        controlsOnHover={saved}
      />
    );
  };

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-2">
        <Label variant="field" htmlFor={id} className="min-w-0 break-words">
          {field.title}
          {field.optional === true && (
            <span className="text-text-secondary font-normal"> {localize('com_ui_optional')}</span>
          )}
        </Label>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-[9rem] flex-1">{renderControl()}</div>
        {saved && !loading && field.optional === true && (
          <Button
            type="button"
            variant="outline"
            className="h-10 shrink-0"
            disabled={disabled}
            aria-label={localize(
              removing ? 'com_ui_mcp_undo_remove_var' : 'com_ui_mcp_remove_var',
              { 0: field.title },
            )}
            onClick={() => onRemove(!removing)}
          >
            {localize(removing ? 'com_ui_undo' : 'com_ui_mcp_delete_saved_value')}
          </Button>
        )}
      </div>
      {missing && (
        <p id={`${id}-error`} className="text-text-destructive text-xs">
          {localize('com_ui_field_required')}
        </p>
      )}
      {description && (
        <p
          id={`${id}-description`}
          className="text-text-secondary [&_a]:text-link text-xs break-words [&_a]:underline"
          dangerouslySetInnerHTML={{ __html: description }}
        />
      )}
    </div>
  );
}
