import { object, string } from 'zod';
import { Label } from '@librechat/client';
import { AuthKeys } from 'librechat-data-provider';
import { FileUpload } from '@librechat/chat/components';
import { useController, useFormContext } from 'react-hook-form';
import { useLocalize, useMultipleKeys } from '~/hooks';
import InputWithLabel from './InputWithLabel';

const CredentialsSchema = object({
  client_email: string().email().min(3),
  project_id: string().min(3),
  private_key: string().min(601),
});

const validateCredentials = (credentials: Record<string, unknown>) => {
  const result = CredentialsSchema.safeParse(credentials);
  return result.success;
};

const GoogleConfig = () => {
  const localize = useLocalize();
  const { control } = useFormContext();
  const { field, fieldState } = useController({
    name: 'userKey',
    control,
    rules: {
      validate: (value) =>
        [AuthKeys.GOOGLE_SERVICE_KEY, AuthKeys.GOOGLE_API_KEY].some(
          (name) => !!getMultiKey(name, value)?.trim(),
        ) || localize('com_endpoint_config_google_key_required'),
    },
  });
  const { getMultiKey, setMultiKey } = useMultipleKeys(field.onChange);

  return (
    <>
      <div className="flex flex-row">
        <Label htmlFor={AuthKeys.GOOGLE_SERVICE_KEY} className="text-start text-sm font-medium">
          {localize('com_endpoint_config_google_service_key')}
        </Label>
        <Label variant="secondary" className="mx-1 text-end text-sm">
          {localize('com_endpoint_config_google_cloud_platform')}
        </Label>
        <br />
      </div>
      <FileUpload
        id={AuthKeys.GOOGLE_SERVICE_KEY}
        className="w-full"
        text={localize('com_endpoint_config_key_import_json_key')}
        successText={localize('com_endpoint_config_key_import_json_key_success')}
        invalidText={localize('com_endpoint_config_key_import_json_key_invalid')}
        validator={validateCredentials}
        onFileSelected={(data) => {
          setMultiKey(AuthKeys.GOOGLE_SERVICE_KEY, JSON.stringify(data), field.value);
        }}
      />
      <InputWithLabel
        ref={field.ref}
        id={AuthKeys.GOOGLE_API_KEY}
        value={getMultiKey(AuthKeys.GOOGLE_API_KEY, field.value) ?? ''}
        onChange={(e: { target: { value: string } }) =>
          setMultiKey(AuthKeys.GOOGLE_API_KEY, e.target.value ?? '', field.value)
        }
        label={localize('com_endpoint_config_google_api_key')}
        subLabel={localize('com_endpoint_config_google_gemini_api')}
        secret
        error={fieldState.error?.message}
      />
    </>
  );
};

export default GoogleConfig;
