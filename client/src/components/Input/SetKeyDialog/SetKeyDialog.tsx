import React, { useId, useState } from 'react';
import { useForm, Controller, FormProvider } from 'react-hook-form';
import { EModelEndpoint, alternateName } from 'librechat-data-provider';
import {
  useRevokeUserKeyMutation,
  useRevokeAllUserKeysMutation,
} from 'librechat-data-provider/react-query';
import {
  Label,
  Button,
  Spinner,
  OGDialog,
  Dropdown,
  OGDialogTitle,
  OGDialogHeader,
  OGDialogFooter,
  OGDialogContent,
  OGDialogDescription,
  useToastContext,
  OGDialogTrigger,
} from '@librechat/client';
import type { TDialogProps } from '~/common';
import { useUserKey, useLocalize, useClockFormat } from '~/hooks';
import { required, formatKeyExpiryLabel } from './utils';
import { NotificationSeverity } from '~/common';
import InputWithLabel from './InputWithLabel';
import CustomConfig from './CustomEndpoint';
import BedrockConfig from './BedrockConfig';
import GoogleConfig from './GoogleConfig';
import OpenAIConfig from './OpenAIConfig';
import OtherConfig from './OtherConfig';
import HelpText from './HelpText';

const endpointComponents = {
  [EModelEndpoint.google]: GoogleConfig,
  [EModelEndpoint.openAI]: OpenAIConfig,
  [EModelEndpoint.custom]: CustomConfig,
  [EModelEndpoint.azureOpenAI]: OpenAIConfig,
  [EModelEndpoint.bedrock]: BedrockConfig,
  default: OtherConfig,
};

const EXPIRY = {
  THIRTY_MINUTES: { label: 'in 30 minutes', value: 30 * 60 * 1000 },
  TWO_HOURS: { label: 'in 2 hours', value: 2 * 60 * 60 * 1000 },
  TWELVE_HOURS: { label: 'in 12 hours', value: 12 * 60 * 60 * 1000 },
  ONE_DAY: { label: 'in 1 day', value: 24 * 60 * 60 * 1000 },
  ONE_WEEK: { label: 'in 7 days', value: 7 * 24 * 60 * 60 * 1000 },
  ONE_MONTH: { label: 'in 30 days', value: 30 * 24 * 60 * 60 * 1000 },
  NEVER: { label: 'never', value: 0 },
};

const defaultValues = {
  userKey: '',
  apiKey: '',
  baseURL: '',
  azureOpenAIApiKey: '',
  azureOpenAIApiInstanceName: '',
  azureOpenAIApiDeploymentName: '',
  azureOpenAIApiVersion: '',
  bedrockAccessKeyId: '',
  bedrockSecretAccessKey: '',
  bedrockSessionToken: '',
  bedrockBearerToken: '',
  // TODO: allow endpoint definitions from user
  // name: '',
  // TODO: add custom endpoint models defined by user
  // models: '',
};

type KeyForm = typeof defaultValues;

const RevokeKeysButton = ({
  endpoint,
  setDialogOpen,
}: {
  endpoint: string;
  setDialogOpen: (open: boolean) => void;
}) => {
  const localize = useLocalize();
  const [open, setOpen] = useState(false);
  const { showToast } = useToastContext();
  const revokeKeyMutation = useRevokeUserKeyMutation(endpoint);
  const revokeKeysMutation = useRevokeAllUserKeysMutation();

  const handleSuccess = () => {
    showToast({
      message: localize('com_ui_revoke_key_success'),
      status: NotificationSeverity.SUCCESS,
    });

    if (!setDialogOpen) {
      return;
    }

    setDialogOpen(false);
  };

  const handleError = () => {
    showToast({
      message: localize('com_ui_revoke_key_error'),
      status: NotificationSeverity.ERROR,
    });
  };

  const onClick = () => {
    revokeKeyMutation.mutate(
      {},
      {
        onSuccess: handleSuccess,
        onError: handleError,
      },
    );
  };

  const isLoading = revokeKeyMutation.isLoading || revokeKeysMutation.isLoading;

  return (
    <div className="flex items-center justify-between">
      <OGDialog open={open} onOpenChange={setOpen}>
        <OGDialogTrigger asChild>
          <Button
            variant="destructive-soft"
            className="flex items-center justify-center duration-200"
            onClick={() => setOpen(true)}
          >
            {localize('com_ui_revoke')}
          </Button>
        </OGDialogTrigger>
        <OGDialogContent className="w-11/12 max-w-[28.125rem]" showCloseButton={false}>
          <OGDialogHeader>
            <OGDialogTitle>{localize('com_ui_revoke_key_endpoint', { 0: endpoint })}</OGDialogTitle>
          </OGDialogHeader>
          <div className="py-4">
            <Label className="text-start text-sm font-medium">
              {localize('com_ui_revoke_key_confirm')}
            </Label>
          </div>
          <OGDialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>
              {localize('com_ui_cancel')}
            </Button>
            <Button variant="destructive" onClick={onClick} disabled={isLoading}>
              {isLoading ? <Spinner /> : localize('com_ui_revoke')}
            </Button>
          </OGDialogFooter>
        </OGDialogContent>
      </OGDialog>
    </div>
  );
};

const SetKeyDialog = ({
  open,
  onOpenChange,
  endpoint,
  endpointType,
  archiveLabel,
  userProvideURL,
  userProvideAccessKeyId,
  userProvideSecretAccessKey,
  userProvideSessionToken,
  userProvideBearerToken,
}: Pick<TDialogProps, 'open' | 'onOpenChange'> & {
  endpoint: EModelEndpoint | string;
  endpointType?: EModelEndpoint;
  archiveLabel?: string;
  userProvideURL?: boolean | null;
  userProvideAccessKeyId?: boolean;
  userProvideSecretAccessKey?: boolean;
  userProvideSessionToken?: boolean;
  userProvideBearerToken?: boolean;
}) => {
  const methods = useForm<KeyForm>({ defaultValues });

  const formId = useId();
  const [expiresAtLabel, setExpiresAtLabel] = useState(EXPIRY.TWELVE_HOURS.label);
  const { savedExpiry, saveUserKey, isSaving } = useUserKey(endpoint);
  const { showToast } = useToastContext();
  const localize = useLocalize();

  const expirationOptions = Object.values(EXPIRY);
  const configuredEndpoint = endpointType ?? endpoint;
  const requiredMessage = (label: 'com_ui_api_key' | 'com_ui_archive_base_url') =>
    localize('com_endpoint_config_required_field', { 0: localize(label) });

  const handleExpirationChange = (label: string) => {
    setExpiresAtLabel(label);
  };

  const handleOpenChange = (next: boolean) => {
    if (!next) {
      /** Keeps what was typed, so only the field errors are gone when the dialog opens again. */
      methods.reset(undefined, { keepValues: true });
    }
    onOpenChange(next);
  };

  const getKeyValue = (data: KeyForm): string | null => {
    if (archiveLabel) {
      const baseURL = data.baseURL.trim();
      return JSON.stringify({ apiKey: data.apiKey.trim(), ...(userProvideURL && { baseURL }) });
    }

    if (configuredEndpoint === EModelEndpoint.azureOpenAI) {
      const apiKey = JSON.stringify({
        azureOpenAIApiKey: data.azureOpenAIApiKey,
        azureOpenAIApiInstanceName: data.azureOpenAIApiInstanceName,
        azureOpenAIApiDeploymentName: data.azureOpenAIApiDeploymentName,
        azureOpenAIApiVersion: data.azureOpenAIApiVersion,
      });
      return JSON.stringify({ apiKey, baseURL: data.baseURL });
    }

    if (configuredEndpoint === EModelEndpoint.bedrock) {
      const bearerToken = userProvideBearerToken ? data.bedrockBearerToken.trim() : '';
      const accessKeyId = userProvideAccessKeyId ? data.bedrockAccessKeyId.trim() : '';
      const secretAccessKey = userProvideSecretAccessKey ? data.bedrockSecretAccessKey.trim() : '';
      const sessionToken = userProvideSessionToken ? data.bedrockSessionToken.trim() : '';
      if (!bearerToken && !accessKeyId && !secretAccessKey && !sessionToken) {
        return null;
      }
      const apiKey = JSON.stringify(
        bearerToken
          ? { bearerToken }
          : {
              ...(accessKeyId && { accessKeyId }),
              ...(secretAccessKey && { secretAccessKey }),
              ...(sessionToken && { sessionToken }),
            },
      );
      return JSON.stringify({ apiKey, baseURL: data.baseURL });
    }

    if (
      configuredEndpoint === EModelEndpoint.openAI ||
      configuredEndpoint === EModelEndpoint.custom
    ) {
      // TODO: handle other user provided options besides baseURL and apiKey
      return JSON.stringify({ apiKey: data.apiKey, baseURL: data.baseURL });
    }

    return data.userKey;
  };

  const submit = methods.handleSubmit(async (data) => {
    const value = getKeyValue(data);
    if (value == null) {
      showToast({
        message: localize('com_endpoint_config_bedrock_credentials_required'),
        status: NotificationSeverity.ERROR,
      });
      return;
    }

    const duration = expirationOptions.find((option) => option.label === expiresAtLabel)?.value;
    const expiresAt = duration === 0 ? null : Date.now() + (duration ?? 0);
    try {
      await saveUserKey(value, expiresAt);
      showToast({
        message: localize('com_ui_save_key_success'),
        status: NotificationSeverity.SUCCESS,
      });
      onOpenChange(false);
      methods.reset();
    } catch {
      // Do not log mutation errors that can contain the submitted credential.
      showToast({
        message: localize('com_ui_save_key_error'),
        status: NotificationSeverity.ERROR,
      });
    }
  });

  const handleSubmit = (event: React.FormEvent) => {
    /** The dialog is portaled, but React still bubbles its submit to a form around the trigger. */
    event.stopPropagation();
    void submit(event);
  };

  const EndpointComponent = endpointComponents[configuredEndpoint] ?? endpointComponents['default'];
  const hour12 = useClockFormat();
  const expired = savedExpiry != null && new Date(savedExpiry) < new Date();
  let savedLabel = '';
  if (savedExpiry === 'never') {
    savedLabel = localize('com_endpoint_config_key_never_expires');
  } else if (savedExpiry != null) {
    savedLabel = expired
      ? localize('com_error_expired_user_key_generic', {
          0: new Date(savedExpiry).toLocaleString(undefined, { hour12 }),
        })
      : formatKeyExpiryLabel(localize, savedExpiry, hour12);
  }

  return (
    <OGDialog open={open} onOpenChange={handleOpenChange}>
      <OGDialogContent className="w-11/12 max-w-2xl">
        <OGDialogHeader>
          <OGDialogTitle>
            {`${localize('com_endpoint_config_key_for')} ${archiveLabel ?? alternateName[endpoint] ?? endpoint}`}
          </OGDialogTitle>
          {archiveLabel && (
            <OGDialogDescription>{localize('com_ui_archive_key_description')}</OGDialogDescription>
          )}
        </OGDialogHeader>
        <form
          id={formId}
          onSubmit={handleSubmit}
          className="grid w-full items-center gap-2 py-2"
          noValidate
        >
          {savedLabel && (
            <small className={expired ? 'text-text-destructive' : 'text-text-secondary'}>
              {savedLabel}
            </small>
          )}
          <Dropdown
            label={`${localize('com_endpoint_config_new_key_expiration')}: `}
            value={expiresAtLabel}
            onChange={handleExpirationChange}
            options={expirationOptions.map((option) => option.label)}
            sizeClasses="w-[min(11.5625rem,90vw)]"
            portal={false}
          />
          {archiveLabel ? (
            <>
              <Controller
                name="apiKey"
                control={methods.control}
                rules={{ validate: required(requiredMessage('com_ui_api_key')) }}
                render={({ field, fieldState }) => (
                  <InputWithLabel
                    {...field}
                    id="apiKey"
                    label={localize('com_ui_api_key')}
                    secret
                    error={fieldState.error?.message}
                  />
                )}
              />
              {userProvideURL && (
                <Controller
                  name="baseURL"
                  control={methods.control}
                  rules={{ validate: required(requiredMessage('com_ui_archive_base_url')) }}
                  render={({ field, fieldState }) => (
                    <InputWithLabel
                      {...field}
                      id="baseURL"
                      label={localize('com_ui_archive_base_url')}
                      error={fieldState.error?.message}
                    />
                  )}
                />
              )}
            </>
          ) : (
            <FormProvider {...methods}>
              <EndpointComponent
                endpoint={endpoint}
                userProvideURL={userProvideURL}
                userProvideAccessKeyId={userProvideAccessKeyId}
                userProvideSecretAccessKey={userProvideSecretAccessKey}
                userProvideSessionToken={userProvideSessionToken}
                userProvideBearerToken={userProvideBearerToken}
              />
            </FormProvider>
          )}
          <HelpText endpoint={endpoint} />
        </form>
        <OGDialogFooter>
          {savedExpiry != null && (
            <RevokeKeysButton endpoint={endpoint} setDialogOpen={handleOpenChange} />
          )}
          <Button type="submit" form={formId} variant="submit" disabled={isSaving}>
            {localize('com_ui_submit')}
          </Button>
        </OGDialogFooter>
      </OGDialogContent>
    </OGDialog>
  );
};

export default SetKeyDialog;
