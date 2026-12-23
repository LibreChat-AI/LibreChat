import { useFormContext, Controller } from 'react-hook-form';
import InputWithLabel from './InputWithLabel';
import { useLocalize } from '~/hooks';
import { required } from './utils';

const OtherConfig = ({ endpoint }: { endpoint: string }) => {
  const localize = useLocalize();
  const { control } = useFormContext();
  return (
    <Controller
      name="userKey"
      control={control}
      rules={{ validate: required(localize('com_ui_key_required')) }}
      render={({ field, fieldState }) => (
        <InputWithLabel
          {...field}
          id={endpoint}
          label={localize('com_endpoint_config_key_name')}
          secret
          error={fieldState.error?.message}
        />
      )}
    />
  );
};

export default OtherConfig;
