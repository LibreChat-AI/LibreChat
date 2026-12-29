import { Input } from '@librechat/client';
import { useFormContext } from 'react-hook-form';
import type { MCPServerFormData } from '../hooks/useMCPServerForm';
import { FieldLabel } from '~/components/Workspace/Page/Field';
import { isValidUrl, normalizeUrl } from '../utils/urlUtils';
import { useLocalize } from '~/hooks';

export default function ConnectionSection() {
  const localize = useLocalize();
  const {
    register,
    formState: { errors },
  } = useFormContext<MCPServerFormData>();

  return (
    <div className="flex min-w-0 flex-col gap-1">
      <FieldLabel htmlFor="url" label={localize('com_ui_mcp_url')} required={true} />
      <Input
        id="url"
        type="url"
        autoComplete="off"
        placeholder={localize('com_ui_mcp_server_url_placeholder')}
        aria-required={true}
        aria-invalid={errors.url ? 'true' : 'false'}
        aria-describedby={errors.url ? 'url-error' : undefined}
        {...register('url', {
          required: localize('com_ui_field_required'),
          validate: (value) => {
            const normalized = normalizeUrl(value);
            return isValidUrl(normalized) || localize('com_ui_mcp_invalid_url');
          },
        })}
      />
      {errors.url && (
        <p id="url-error" role="alert" className="text-status-error text-xs wrap-anywhere">
          {errors.url.message}
        </p>
      )}
    </div>
  );
}
