import { EModelEndpoint } from 'librechat-data-provider';
import { useFormContext, Controller } from 'react-hook-form';
import InputWithLabel from './InputWithLabel';
import { useLocalize } from '~/hooks';
import { required } from './utils';

const azureFields = [
  { name: 'azureOpenAIApiKey', label: 'Azure OpenAI API Key', secret: true },
  { name: 'azureOpenAIApiInstanceName', label: 'Azure OpenAI Instance Name' },
  { name: 'azureOpenAIApiDeploymentName', label: 'Azure OpenAI Deployment Name' },
  { name: 'azureOpenAIApiVersion', label: 'Azure OpenAI API Version' },
];
const openAIFields = [{ name: 'apiKey', label: 'OpenAI API Key', secret: true }];

const OpenAIConfig = ({
  endpoint,
  userProvideURL,
}: {
  endpoint: EModelEndpoint | string;
  userProvideURL?: boolean | null;
}) => {
  const localize = useLocalize();
  const { control } = useFormContext();
  const fields = endpoint === EModelEndpoint.azureOpenAI ? azureFields : openAIFields;
  return (
    <div>
      {fields.map(({ name, label, secret }) => (
        <div key={name}>
          <Controller
            name={name}
            control={control}
            rules={{
              validate: required(localize('com_endpoint_config_required_field', { 0: label })),
            }}
            render={({ field, fieldState }) => (
              <InputWithLabel
                id={name}
                {...field}
                label={label}
                labelClassName="mb-1"
                secret={secret}
                error={fieldState.error?.message}
              />
            )}
          />
        </div>
      ))}
      {userProvideURL && (
        <div>
          <Controller
            name="baseURL"
            control={control}
            render={({ field }) => (
              <InputWithLabel
                id="baseURL"
                {...field}
                label={'API Base URL'}
                subLabel={'(Optional)'}
                labelClassName="mb-1"
              />
            )}
          />
        </div>
      )}
    </div>
  );
};

export default OpenAIConfig;
