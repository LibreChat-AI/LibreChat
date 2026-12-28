import { useFormContext, Controller } from 'react-hook-form';
import type { EModelEndpoint } from 'librechat-data-provider';
import InputWithLabel from './InputWithLabel';
import { useLocalize } from '~/hooks';
import { required } from './utils';

const BedrockConfig = ({
  userProvideAccessKeyId,
  userProvideSecretAccessKey,
  userProvideSessionToken,
  userProvideBearerToken,
}: {
  endpoint: EModelEndpoint | string;
  userProvideURL?: boolean | null;
  userProvideAccessKeyId?: boolean;
  userProvideSecretAccessKey?: boolean;
  userProvideSessionToken?: boolean;
  userProvideBearerToken?: boolean;
}) => {
  const { control } = useFormContext();
  const localize = useLocalize();

  const accessFields = [
    userProvideAccessKeyId && {
      name: 'bedrockAccessKeyId',
      label: localize('com_endpoint_config_bedrock_access_key_id'),
      secret: false,
    },
    userProvideSecretAccessKey && {
      name: 'bedrockSecretAccessKey',
      label: localize('com_endpoint_config_bedrock_secret_access_key'),
      secret: true,
    },
    userProvideSessionToken && {
      name: 'bedrockSessionToken',
      label: localize('com_endpoint_config_bedrock_session_token'),
      secret: true,
    },
  ].filter((field) => !!field);
  const bearerLabel = localize('com_endpoint_config_bedrock_bearer_token');
  const requiredMessage = (label: string) =>
    localize('com_endpoint_config_required_field', { 0: label });

  return (
    <div>
      {accessFields.map(({ name, label, secret }) => (
        <div key={name}>
          <Controller
            name={name}
            control={control}
            rules={{
              /** A Bedrock API key replaces the access keys. */
              validate: (value, values) =>
                (userProvideBearerToken && !!values.bedrockBearerToken.trim()) ||
                required(requiredMessage(label))(value),
            }}
            render={({ field, fieldState }) => (
              <InputWithLabel
                id={name}
                {...field}
                label={label}
                secret={secret}
                labelClassName="mb-1"
                error={fieldState.error?.message}
              />
            )}
          />
        </div>
      ))}
      {userProvideBearerToken && (
        <div>
          <Controller
            name="bedrockBearerToken"
            control={control}
            rules={
              accessFields.length > 0
                ? { deps: accessFields.map(({ name }) => name) }
                : { validate: required(requiredMessage(bearerLabel)) }
            }
            render={({ field, fieldState }) => (
              <InputWithLabel
                id="bedrockBearerToken"
                {...field}
                label={bearerLabel}
                secret
                labelClassName="mb-1"
                error={fieldState.error?.message}
              />
            )}
          />
        </div>
      )}
    </div>
  );
};

export default BedrockConfig;
