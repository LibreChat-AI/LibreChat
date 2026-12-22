import { EModelEndpoint } from 'librechat-data-provider';
import { useFormContext, Controller } from 'react-hook-form';
import InputWithLabel from './InputWithLabel';
import { useLocalize } from '~/hooks';
import { required } from './utils';

const CustomEndpoint = ({
  endpoint,
  userProvideURL,
}: {
  endpoint: EModelEndpoint | string;
  userProvideURL?: boolean | null;
}) => {
  const localize = useLocalize();
  const { control } = useFormContext();
  const keyLabel = `${endpoint} API Key`;
  const urlLabel = `${endpoint} API URL`;
  return (
    <div>
      <Controller
        name="apiKey"
        control={control}
        rules={{
          validate: required(localize('com_endpoint_config_required_field', { 0: keyLabel })),
        }}
        render={({ field, fieldState }) => (
          <InputWithLabel
            id="apiKey"
            {...field}
            label={keyLabel}
            labelClassName="mb-1"
            secret
            error={fieldState.error?.message}
          />
        )}
      />
      {userProvideURL && (
        <Controller
          name="baseURL"
          control={control}
          rules={{
            validate: required(localize('com_endpoint_config_required_field', { 0: urlLabel })),
          }}
          render={({ field, fieldState }) => (
            <InputWithLabel
              id="baseURL"
              {...field}
              label={urlLabel}
              labelClassName="mb-1"
              error={fieldState.error?.message}
            />
          )}
        />
      )}
    </div>
  );
};

export default CustomEndpoint;
