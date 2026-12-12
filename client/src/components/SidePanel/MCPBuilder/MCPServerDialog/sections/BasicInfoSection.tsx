import { useState } from 'react';
import { useFormContext } from 'react-hook-form';
import { Input, Textarea } from '@librechat/client';
import { MAX_MCP_ICON_PATH_LENGTH, MCP_SERVER_TITLE_PATTERN } from 'librechat-data-provider';
import type { MCPServerFormData } from '../hooks/useMCPServerForm';
import { useMCPServerContactEnabled } from '~/components/MCP/MCPServerContact';
import { sanitizeSvg, svgToDataUri, validateEmail } from '~/utils';
import { FieldLabel } from '~/components/Workspace/Page/Field';
import MCPIcon from '~/components/SidePanel/Agents/MCPIcon';
import { useLocalize } from '~/hooks';

/** Largest file whose base64 data URI can still fit `MAX_MCP_ICON_PATH_LENGTH`. */
const MAX_ICON_FILE_BYTES = Math.floor((MAX_MCP_ICON_PATH_LENGTH * 3) / 4);
const MAX_ICON_FILE_KB = Math.floor(MAX_ICON_FILE_BYTES / 1024);

export default function BasicInfoSection() {
  const localize = useLocalize();
  const showMcpServerContact = useMCPServerContactEnabled();
  const {
    register,
    watch,
    setValue,
    formState: { errors },
  } = useFormContext<MCPServerFormData>();

  const iconValue = watch('icon');
  /* Local rather than a form error: a rejected pick keeps the previous icon, so it
   * must not block saving the rest of the form. */
  const [iconRejected, setIconRejected] = useState(false);

  /* The server drops any icon over the cap, so refuse it here instead of previewing
   * an icon that vanishes on save. */
  const applyIcon = (dataUri: string) => {
    if (dataUri.length > MAX_MCP_ICON_PATH_LENGTH) {
      setIconRejected(true);
      return;
    }
    setIconRejected(false);
    /* An icon alone is a change to save: mark it so the Save gate and the leave prompt see it. */
    setValue('icon', dataUri, { shouldDirty: true });
  };

  const handleIconChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) {
      return;
    }
    if (file.size > MAX_ICON_FILE_BYTES) {
      setIconRejected(true);
      return;
    }

    const reader = new FileReader();
    const isSvg = file.type === 'image/svg+xml' || /\.svg$/i.test(file.name);
    reader.onloadend = () => {
      if (typeof reader.result !== 'string') {
        return;
      }
      applyIcon(isSvg ? svgToDataUri(sanitizeSvg(reader.result)) : reader.result);
    };
    if (isSvg) {
      reader.readAsText(file);
    } else {
      reader.readAsDataURL(file);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      {/* Icon + Name row */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start">
        <div className="shrink-0 space-y-1.5">
          <MCPIcon
            icon={iconValue}
            onIconChange={handleIconChange}
            errorId={iconRejected ? 'mcp-icon-error' : undefined}
          />
          {iconRejected && (
            <p id="mcp-icon-error" role="alert" className="text-text-destructive text-xs">
              {localize('com_ui_icon_too_large', { 0: MAX_ICON_FILE_KB })}
            </p>
          )}
        </div>
        <div className="flex w-full min-w-0 flex-col gap-1 sm:flex-1">
          <FieldLabel
            htmlFor="mcp-title"
            label={localize('com_ui_name')}
            required={true}
            error={errors.title?.message}
            errorId="mcp-title-error"
          />
          <Input
            id="mcp-title"
            autoComplete="off"
            placeholder={localize('com_agents_mcp_name_placeholder')}
            aria-required={true}
            aria-invalid={errors.title ? 'true' : 'false'}
            aria-describedby={errors.title ? 'mcp-title-error' : undefined}
            {...register('title', {
              required: localize('com_ui_field_required'),
              pattern: {
                value: MCP_SERVER_TITLE_PATTERN,
                message: localize('com_ui_mcp_title_invalid'),
              },
            })}
          />
        </div>
      </div>

      {/* Description */}
      <div className="flex flex-col gap-1">
        <FieldLabel htmlFor="mcp-description" label={localize('com_ui_description')} />
        <Textarea
          id="mcp-description"
          rows={3}
          placeholder={localize('com_agents_mcp_description_placeholder')}
          {...register('description')}
        />
      </div>

      {showMcpServerContact && (
        <fieldset className="flex flex-col gap-2">
          <legend className="text-sm font-medium">{localize('com_ui_support_contact')}</legend>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="flex min-w-0 flex-col gap-1">
              <FieldLabel
                htmlFor="mcp-support-contact-name"
                label={localize('com_ui_support_contact_name')}
                error={errors.support_contact?.name?.message}
                errorId="mcp-support-contact-name-error"
              />
              <Input
                id="mcp-support-contact-name"
                autoComplete="name"
                placeholder={localize('com_ui_support_contact_name_placeholder')}
                aria-invalid={errors.support_contact?.name ? 'true' : 'false'}
                aria-describedby={
                  errors.support_contact?.name ? 'mcp-support-contact-name-error' : undefined
                }
                {...register('support_contact.name', {
                  minLength: {
                    value: 3,
                    message: localize('com_ui_support_contact_name_min_length', { minLength: 3 }),
                  },
                })}
              />
            </div>
            <div className="flex min-w-0 flex-col gap-1">
              <FieldLabel
                htmlFor="mcp-support-contact-email"
                label={localize('com_ui_support_contact_email')}
                error={errors.support_contact?.email?.message}
                errorId="mcp-support-contact-email-error"
              />
              <Input
                id="mcp-support-contact-email"
                type="email"
                autoComplete="email"
                placeholder={localize('com_ui_support_contact_email_placeholder')}
                aria-invalid={errors.support_contact?.email ? 'true' : 'false'}
                aria-describedby={
                  errors.support_contact?.email ? 'mcp-support-contact-email-error' : undefined
                }
                {...register('support_contact.email', {
                  validate: (value) =>
                    validateEmail(value, localize('com_ui_support_contact_email_invalid')),
                })}
              />
            </div>
          </div>
        </fieldset>
      )}
    </div>
  );
}
