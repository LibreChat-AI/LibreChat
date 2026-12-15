import React, { useId, useRef, useState } from 'react';
import { InfoIcon } from 'lucide-react';
import { useForm, Controller, FormProvider } from 'react-hook-form';
import { EModelEndpoint, alternateName } from 'librechat-data-provider';
import {
  useRevokeUserKeyMutation,
  useRevokeAllUserKeysMutation,
} from 'librechat-data-provider/react-query';
import {
  Button,
  Popover,
  Spinner,
  OGDialog,
  Dropdown,
  OGDialogTitle,
  OGDialogHeader,
  PopoverPortal,
  OGDialogFooter,
  InfoHoverCard,
  PopoverContent,
  PopoverTrigger,
  OGDialogContent,
  useToastContext,
  OGDialogTrigger,
} from '@librechat/client';
import type { TDialogProps } from '~/common';
import { useUserKey, useLocalize, useClockFormat } from '~/hooks';
import HelpText, { hasHelpText } from './HelpText';
import { NotificationSeverity } from '~/common';
import { formatKeyExpiryLabel } from './utils';
import InputWithLabel from './InputWithLabel';
import CustomConfig from './CustomEndpoint';
import BedrockConfig from './BedrockConfig';
import GoogleConfig from './GoogleConfig';
import OpenAIConfig from './OpenAIConfig';
import OtherConfig from './OtherConfig';

const endpointComponents = {
  [EModelEndpoint.google]: GoogleConfig,
  [EModelEndpoint.openAI]: OpenAIConfig,
  [EModelEndpoint.custom]: CustomConfig,
  [EModelEndpoint.azureOpenAI]: OpenAIConfig,
  [EModelEndpoint.bedrock]: BedrockConfig,
  default: OtherConfig,
};

const formSet: Set<string> = new Set([
  EModelEndpoint.openAI,
  EModelEndpoint.custom,
  EModelEndpoint.azureOpenAI,
  EModelEndpoint.bedrock,
]);

const EXPIRY = {
  THIRTY_MINUTES: { label: 'in 30 minutes', value: 30 * 60 * 1000 },
  TWO_HOURS: { label: 'in 2 hours', value: 2 * 60 * 60 * 1000 },
  TWELVE_HOURS: { label: 'in 12 hours', value: 12 * 60 * 60 * 1000 },
  ONE_DAY: { label: 'in 1 day', value: 24 * 60 * 60 * 1000 },
  ONE_WEEK: { label: 'in 7 days', value: 7 * 24 * 60 * 60 * 1000 },
  ONE_MONTH: { label: 'in 30 days', value: 30 * 24 * 60 * 60 * 1000 },
  NEVER: { label: 'never', value: 0 },
};

const RevokeKeysButton = ({
  endpoint,
  name,
  disabled,
  setDialogOpen,
}: {
  endpoint: string;
  name: string;
  disabled: boolean;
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
          <Button variant="outline" onClick={() => setOpen(true)} disabled={disabled}>
            {localize('com_ui_remove_key')}
          </Button>
        </OGDialogTrigger>
        <OGDialogContent className="w-11/12 max-w-md">
          <OGDialogHeader>
            <OGDialogTitle>{localize('com_ui_remove_key_title', { 0: name })}</OGDialogTitle>
          </OGDialogHeader>
          <OGDialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>
              {localize('com_ui_cancel')}
            </Button>
            <Button variant="destructive" onClick={onClick} disabled={isLoading}>
              {isLoading ? <Spinner /> : localize('com_ui_remove')}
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
  const methods = useForm({
    defaultValues: {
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
    },
  });

  const [userKey, setUserKey] = useState('');
  const [expiresAtLabel, setExpiresAtLabel] = useState(EXPIRY.TWELVE_HOURS.label);
  const { getExpiry, saveUserKey, isSaving } = useUserKey(endpoint);
  const { showToast } = useToastContext();
  const localize = useLocalize();
  const expiresId = useId();
  const contentRef = useRef<HTMLDivElement>(null);

  const expirationOptions = Object.values(EXPIRY);
  const configuredEndpoint = endpointType ?? endpoint;

  const handleExpirationChange = (label: string) => {
    setExpiresAtLabel(label);
  };

  const submit = async () => {
    const selectedOption = expirationOptions.find((option) => option.label === expiresAtLabel);
    let expiresAt: number | null;

    if (selectedOption?.value === 0) {
      expiresAt = null;
    } else {
      expiresAt = Date.now() + (selectedOption ? selectedOption.value : 0);
    }

    const saveKey = async (key: string) => {
      try {
        await saveUserKey(key, expiresAt);
        showToast({
          message: localize('com_ui_save_key_success'),
          status: NotificationSeverity.SUCCESS,
        });
        onOpenChange(false);
        return true;
      } catch {
        // Do not log mutation errors that can contain the submitted credential.
        showToast({
          message: localize('com_ui_save_key_error'),
          status: NotificationSeverity.ERROR,
        });
        return false;
      }
    };

    if (archiveLabel) {
      const apiKey = methods.getValues('apiKey').trim();
      const baseURL = methods.getValues('baseURL').trim();
      if (!apiKey || (userProvideURL && !baseURL)) {
        const field = localize(apiKey ? 'com_ui_archive_base_url' : 'com_ui_api_key');
        showToast({
          message: `${localize('com_endpoint_config_required_fields')} ${field}`,
          status: NotificationSeverity.ERROR,
        });
        return;
      }
      if (await saveKey(JSON.stringify({ apiKey, ...(userProvideURL && { baseURL }) }))) {
        methods.reset();
      }
      return;
    }

    if (formSet.has(endpoint) || formSet.has(endpointType ?? '')) {
      // TODO: handle other user provided options besides baseURL and apiKey
      await methods.handleSubmit(async (data) => {
        const isAzure = configuredEndpoint === EModelEndpoint.azureOpenAI;
        const isBedrock = configuredEndpoint === EModelEndpoint.bedrock;
        const isOpenAIBase = isAzure || configuredEndpoint === EModelEndpoint.openAI;
        if (isAzure) {
          data.apiKey = 'n/a';
        }

        const emptyValues = Object.keys(data).filter((key) => {
          if (!isAzure && key.startsWith('azure')) {
            return false;
          }
          if (!isBedrock && key.startsWith('bedrock')) {
            return false;
          }
          if (isOpenAIBase && key === 'baseURL') {
            return false;
          }
          if (key === 'baseURL' && !(userProvideURL ?? false)) {
            return false;
          }
          return data[key] === '';
        });

        if (isBedrock) {
          const bearerToken = userProvideBearerToken ? data.bedrockBearerToken?.trim() : '';
          const accessKeyId = userProvideAccessKeyId ? data.bedrockAccessKeyId?.trim() : '';
          const secretAccessKey = userProvideSecretAccessKey
            ? data.bedrockSecretAccessKey?.trim()
            : '';
          const sessionToken = userProvideSessionToken ? data.bedrockSessionToken?.trim() : '';
          const accessKeyIdLabel = localize('com_endpoint_config_bedrock_access_key_id');
          const secretAccessKeyLabel = localize('com_endpoint_config_bedrock_secret_access_key');
          const sessionTokenLabel = localize('com_endpoint_config_bedrock_session_token');
          const bearerTokenLabel = localize('com_endpoint_config_bedrock_bearer_token');
          const canSubmitBearerToken = !!bearerToken;
          const hasUserProvidedAccessKeyAuth =
            !!userProvideAccessKeyId || !!userProvideSecretAccessKey || !!userProvideSessionToken;
          const missingFields = [
            !canSubmitBearerToken && !hasUserProvidedAccessKeyAuth && userProvideBearerToken
              ? bearerTokenLabel
              : '',
            !canSubmitBearerToken && userProvideAccessKeyId && !accessKeyId ? accessKeyIdLabel : '',
            !canSubmitBearerToken && userProvideSecretAccessKey && !secretAccessKey
              ? secretAccessKeyLabel
              : '',
            !canSubmitBearerToken && userProvideSessionToken && !sessionToken
              ? sessionTokenLabel
              : '',
          ].filter(Boolean);

          if (!canSubmitBearerToken && missingFields.length > 0) {
            showToast({
              message: `${localize('com_endpoint_config_required_fields')} ${missingFields.join(', ')}`,
              status: NotificationSeverity.ERROR,
            });
            onOpenChange(true);
            return;
          }

          if (!canSubmitBearerToken && !hasUserProvidedAccessKeyAuth) {
            showToast({
              message: localize('com_endpoint_config_bedrock_credentials_required'),
              status: NotificationSeverity.ERROR,
            });
            onOpenChange(true);
            return;
          }
        } else if (emptyValues.length > 0) {
          showToast({
            message: `${localize('com_endpoint_config_required_fields')} ${emptyValues.join(', ')}`,
            status: NotificationSeverity.ERROR,
          });
          onOpenChange(true);
          return;
        }

        const {
          apiKey,
          baseURL,
          bedrockAccessKeyId,
          bedrockSecretAccessKey,
          bedrockSessionToken,
          bedrockBearerToken,
          ...azureOptions
        } = data;
        const userProvidedData = { apiKey, baseURL };
        if (isAzure) {
          userProvidedData.apiKey = JSON.stringify({
            azureOpenAIApiKey: azureOptions.azureOpenAIApiKey,
            azureOpenAIApiInstanceName: azureOptions.azureOpenAIApiInstanceName,
            azureOpenAIApiDeploymentName: azureOptions.azureOpenAIApiDeploymentName,
            azureOpenAIApiVersion: azureOptions.azureOpenAIApiVersion,
          });
        } else if (isBedrock) {
          const bearerToken = userProvideBearerToken ? bedrockBearerToken.trim() : '';
          const accessKeyId = userProvideAccessKeyId ? bedrockAccessKeyId.trim() : '';
          const secretAccessKey = userProvideSecretAccessKey ? bedrockSecretAccessKey.trim() : '';
          const sessionToken = userProvideSessionToken ? bedrockSessionToken.trim() : '';

          if (bearerToken) {
            userProvidedData.apiKey = JSON.stringify({
              bearerToken,
            });
          } else {
            userProvidedData.apiKey = JSON.stringify({
              ...(accessKeyId && { accessKeyId }),
              ...(secretAccessKey && { secretAccessKey }),
              ...(sessionToken && { sessionToken }),
            });
          }
        }

        if (await saveKey(JSON.stringify(userProvidedData))) methods.reset();
      })();
      return;
    }

    if (!userKey.trim()) {
      showToast({
        message: localize('com_ui_key_required'),
        status: NotificationSeverity.ERROR,
      });
      return;
    }

    if (await saveKey(userKey)) setUserKey('');
  };

  const EndpointComponent = endpointComponents[configuredEndpoint] ?? endpointComponents['default'];
  const expiryTime = getExpiry();
  const hour12 = useClockFormat();
  let currentExpiryLabel: string | null = null;
  if (expiryTime === 'never') {
    currentExpiryLabel = localize('com_endpoint_config_key_never_expires');
  } else if (expiryTime !== undefined) {
    currentExpiryLabel = formatKeyExpiryLabel(localize, expiryTime, hour12);
  }

  const name = archiveLabel ?? alternateName[endpoint] ?? endpoint;
  /** What used to sit around the fields, read on demand: the current key's expiry, the archive
   *  note, how keys are kept, and the provider's own instructions. */
  const notes = (
    <>
      {currentExpiryLabel && <p>{currentExpiryLabel}</p>}
      {archiveLabel && <p>{localize('com_ui_archive_key_description')}</p>}
      <p>{localize('com_ui_key_stored_encrypted')}</p>
    </>
  );
  const infoLabel = localize('com_ui_more_info');
  /* Provider instructions carry links, and a hovercard portals outside the dialog's focus trap
   * where Tab cannot reach them, so those open in a popover, which takes focus with it. */
  const hint = hasHelpText(endpoint) ? (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="quiet" size="icon-inline" aria-label={infoLabel}>
          <InfoIcon className="size-4" aria-hidden="true" />
        </Button>
      </PopoverTrigger>
      <PopoverPortal>
        <PopoverContent aria-label={infoLabel} className="w-80 max-w-[calc(100vw-2rem)]">
          <div className="text-text-secondary space-y-2 p-3 text-sm leading-relaxed">
            {notes}
            <HelpText endpoint={endpoint} />
          </div>
        </PopoverContent>
      </PopoverPortal>
    </Popover>
  ) : (
    <InfoHoverCard icon="info" label={infoLabel} content={notes} />
  );

  return (
    <OGDialog open={open} onOpenChange={onOpenChange}>
      <OGDialogContent
        ref={contentRef}
        className="w-11/12 max-w-md"
        onOpenAutoFocus={(event) => {
          /* The first focusable is the info trigger, which opens its card on focus: start in the
           * first editable field instead, past a credentials upload's hidden file input. */
          event.preventDefault();
          const field = contentRef.current?.querySelector<HTMLElement>(
            'input:not([type="file"]):not([type="hidden"]):not(:disabled), textarea:not(:disabled)',
          );
          (field ?? contentRef.current)?.focus();
        }}
      >
        <OGDialogHeader>
          <OGDialogTitle>{localize('com_ui_endpoint_key', { 0: name })}</OGDialogTitle>
        </OGDialogHeader>
        <div className="flex w-full flex-col gap-4">
          <div className="[&>*:first-child]:mt-0 [&>form>*:first-child]:mt-0">
            {archiveLabel ? (
              <>
                <Controller
                  name="apiKey"
                  control={methods.control}
                  render={({ field }) => (
                    <InputWithLabel
                      {...field}
                      id="apiKey"
                      label={localize('com_ui_api_key')}
                      hint={hint}
                      secret
                    />
                  )}
                />
                {userProvideURL && (
                  <Controller
                    name="baseURL"
                    control={methods.control}
                    render={({ field }) => (
                      <InputWithLabel
                        {...field}
                        id="baseURL"
                        label={localize('com_ui_archive_base_url')}
                      />
                    )}
                  />
                )}
              </>
            ) : (
              <FormProvider {...methods}>
                <EndpointComponent
                  userKey={userKey}
                  endpoint={endpoint}
                  setUserKey={setUserKey}
                  hint={hint}
                  userProvideURL={userProvideURL}
                  userProvideAccessKeyId={userProvideAccessKeyId}
                  userProvideSecretAccessKey={userProvideSecretAccessKey}
                  userProvideSessionToken={userProvideSessionToken}
                  userProvideBearerToken={userProvideBearerToken}
                />
              </FormProvider>
            )}
          </div>
          <div className="flex items-center justify-between gap-3">
            <span id={expiresId} className="text-text-primary text-sm">
              {localize('com_ui_expires')}
            </span>
            <Dropdown
              value={expiresAtLabel}
              onChange={handleExpirationChange}
              options={expirationOptions.map((option) => option.label)}
              aria-labelledby={expiresId}
              sizeClasses="w-[min(10.5rem,60vw)]"
              portal={false}
            />
          </div>
        </div>
        <div className="flex items-center justify-between gap-3 pt-2">
          <RevokeKeysButton
            endpoint={endpoint}
            name={name}
            disabled={!(expiryTime ?? '')}
            setDialogOpen={onOpenChange}
          />
          <Button variant="submit" onClick={submit} disabled={isSaving}>
            {localize('com_ui_save')}
          </Button>
        </div>
      </OGDialogContent>
    </OGDialog>
  );
};

export default SetKeyDialog;
