import { useId, useMemo, useState } from 'react';
import { Copy, CopyCheck } from 'lucide';
import { useFormContext, useWatch } from 'react-hook-form';
import {
  Permissions,
  PermissionTypes,
  TokenExchangeMethodEnum,
  apiBaseUrl,
} from 'librechat-data-provider';
import {
  Input,
  Radio,
  Button,
  Checkbox,
  MorphIcon,
  SecretInput,
  TooltipAnchor,
  useToastContext,
} from '@librechat/client';
import type { MCPServerFormData } from '../hooks/useMCPServerForm';
import { AuthTypeEnum, AuthorizationTypeEnum } from '../hooks/useMCPServerForm';
import { useLocalize, useCopyToClipboard, useHasAccess } from '~/hooks';
import { FieldLabel } from '~/components/Workspace/Page/Field';
import { RowHead } from '~/components/Workspace/Page/Section';
import { Collapse } from '~/components/ui';

interface AuthSectionProps {
  isEditMode: boolean;
  serverName?: string;
}

const AUTO_TOKEN_EXCHANGE_METHOD = 'auto';
/** A phone page gives every button a 44px minimum width, which would stop a segment from
 *  growing to its label and keep the group from wrapping, so the segment asks for its label. */
const WRAP_SEGMENT = 'min-w-fit!';

export default function AuthSection({ isEditMode, serverName }: AuthSectionProps) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const {
    register,
    setValue,
    formState: { errors, defaultValues },
  } = useFormContext<MCPServerFormData>();

  const secret = useWatch<MCPServerFormData, 'auth.oauth_client_secret'>({
    name: 'auth.oauth_client_secret',
  });
  const hasClientId = Boolean(defaultValues?.auth?.oauth_client_id?.trim());
  const needsClientId =
    !hasClientId && (defaultValues?.auth?.auth_type !== AuthTypeEnum.OAuth || !!secret);
  const methodId = useId();
  const [isCopying, setIsCopying] = useState(false);

  const canConfigureObo = useHasAccess({
    permissionType: PermissionTypes.MCP_SERVERS,
    permission: Permissions.CONFIGURE_OBO,
  });

  const authType = useWatch<MCPServerFormData, 'auth.auth_type'>({
    name: 'auth.auth_type',
  }) as AuthTypeEnum;

  const apiKeySource = useWatch<MCPServerFormData, 'auth.api_key_source'>({
    name: 'auth.api_key_source',
  }) as 'admin' | 'user';

  const authorizationType = useWatch<MCPServerFormData, 'auth.api_key_authorization_type'>({
    name: 'auth.api_key_authorization_type',
  }) as AuthorizationTypeEnum;

  const tokenExchangeMethod = useWatch<MCPServerFormData, 'auth.oauth_token_exchange_method'>({
    name: 'auth.oauth_token_exchange_method',
  });

  const redirectUri = serverName
    ? new URL(`${apiBaseUrl()}/api/mcp/${serverName}/oauth/callback`, window.location.origin).href
    : '';

  const copyLink = useCopyToClipboard({ text: redirectUri });

  /**
   * Show OBO as a selectable auth option only when the caller has the permission.
   * Edit-mode carve-out: if the form was loaded for a server that already uses OBO
   * and the caller has since lost the permission, surface OBO in the radio so the
   * current auth state is visible — but mark every OBO control disabled (and
   * disable the radio itself, so the user can't switch away) since the backend
   * also rejects modifying OBO without the permission.
   */
  const showOboOption = canConfigureObo || authType === AuthTypeEnum.OBO;
  const isOboLockedReadOnly = !canConfigureObo && authType === AuthTypeEnum.OBO;

  const authTypeOptions = useMemo(() => {
    const options = [
      { value: AuthTypeEnum.None, label: localize('com_ui_no_auth') },
      { value: AuthTypeEnum.ServiceHttp, label: localize('com_ui_api_key') },
      { value: AuthTypeEnum.OAuth, label: 'OAuth' },
    ];
    if (showOboOption) {
      options.push({
        value: AuthTypeEnum.OBO,
        label: localize('com_ui_obo'),
      });
    }
    return options;
  }, [localize, showOboOption]);

  const headerFormatOptions = useMemo(
    () => [
      { value: AuthorizationTypeEnum.Bearer, label: localize('com_ui_bearer') },
      { value: AuthorizationTypeEnum.Basic, label: localize('com_ui_basic') },
      { value: AuthorizationTypeEnum.Custom, label: localize('com_ui_custom') },
    ],
    [localize],
  );

  const dirty = { shouldDirty: true };

  return (
    <div>
      <RowHead
        id={methodId}
        label={localize('com_ui_mcp_auth_method')}
        info={localize('com_ui_mcp_auth_info')}
      />
      <Radio
        options={authTypeOptions}
        value={authType || AuthTypeEnum.None}
        onChange={(val) => setValue('auth.auth_type', val as AuthTypeEnum, dirty)}
        fullWidth
        wrap
        buttonClassName={WRAP_SEGMENT}
        disabled={isOboLockedReadOnly}
        aria-labelledby={methodId}
      />

      {/* API Key Fields */}
      <Collapse open={authType === AuthTypeEnum.ServiceHttp}>
        <div className="flex flex-col gap-4 pt-4">
          <div className="flex items-center gap-2">
            <Checkbox
              id="user_provides_key"
              checked={apiKeySource === 'user'}
              onCheckedChange={(checked) =>
                setValue('auth.api_key_source', checked ? 'user' : 'admin', dirty)
              }
              aria-labelledby="user_provides_key_label"
            />
            <label
              id="user_provides_key_label"
              htmlFor="user_provides_key"
              className="cursor-pointer text-sm"
            >
              {localize('com_ui_user_provides_key')}
            </label>
          </div>

          {/* API Key input - only when admin provides */}
          <Collapse open={apiKeySource !== 'user'}>
            <div className="flex flex-col gap-1">
              <FieldLabel htmlFor="api_key" label={localize('com_ui_api_key')} />
              <SecretInput
                id="api_key"
                placeholder="sk-..."
                controlsOnHover
                {...register('auth.api_key')}
              />
            </div>
          </Collapse>

          <div className="flex flex-col gap-1">
            <FieldLabel
              id="header-format-label"
              htmlFor="header-format"
              label={localize('com_ui_header_format')}
            />
            <Radio
              options={headerFormatOptions}
              value={authorizationType || AuthorizationTypeEnum.Bearer}
              onChange={(val) =>
                setValue('auth.api_key_authorization_type', val as AuthorizationTypeEnum, dirty)
              }
              fullWidth
              wrap
              buttonClassName={WRAP_SEGMENT}
              aria-labelledby="header-format-label"
            />
          </div>

          {/* Custom header name */}
          <Collapse open={authorizationType === AuthorizationTypeEnum.Custom}>
            <div className="flex flex-col gap-1">
              <FieldLabel htmlFor="custom_header" label={localize('com_ui_custom_header_name')} />
              <Input
                id="custom_header"
                placeholder="X-Api-Key"
                {...register('auth.api_key_custom_header')}
              />
            </div>
          </Collapse>
        </div>
      </Collapse>

      {/* OAuth Fields */}
      <Collapse open={authType === AuthTypeEnum.OAuth}>
        <div className="flex flex-col gap-4 pt-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="flex min-w-0 flex-col gap-1">
              <FieldLabel
                htmlFor="oauth_client_id"
                label={localize('com_ui_client_id')}
                required={needsClientId}
                error={errors.auth?.oauth_client_id ? localize('com_ui_field_required') : undefined}
                errorId="oauth-client-id-error"
              />
              <SecretInput
                id="oauth_client_id"
                autoComplete="new-password"
                data-lpignore="true"
                data-1p-ignore="true"
                controlsOnHover
                placeholder={hasClientId ? localize('com_ui_leave_blank_to_keep') : ''}
                aria-required={needsClientId}
                aria-invalid={errors.auth?.oauth_client_id ? 'true' : 'false'}
                aria-describedby={
                  errors.auth?.oauth_client_id ? 'oauth-client-id-error' : undefined
                }
                {...register('auth.oauth_client_id', {
                  validate: (value) =>
                    authType !== AuthTypeEnum.OAuth || !needsClientId || !!value?.trim(),
                })}
              />
            </div>
            <div className="flex min-w-0 flex-col gap-1">
              <FieldLabel htmlFor="oauth_client_secret" label={localize('com_ui_client_secret')} />
              <SecretInput
                id="oauth_client_secret"
                placeholder={isEditMode ? localize('com_ui_leave_blank_to_keep') : ''}
                controlsOnHover
                {...register('auth.oauth_client_secret')}
              />
            </div>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="flex min-w-0 flex-col gap-1">
              <FieldLabel htmlFor="oauth_authorization_url" label={localize('com_ui_auth_url')} />
              <Input
                id="oauth_authorization_url"
                placeholder="https://..."
                {...register('auth.oauth_authorization_url')}
              />
            </div>
            <div className="flex min-w-0 flex-col gap-1">
              <FieldLabel htmlFor="oauth_token_url" label={localize('com_ui_token_url')} />
              <Input
                id="oauth_token_url"
                placeholder="https://..."
                {...register('auth.oauth_token_url')}
              />
            </div>
          </div>

          <div className="flex flex-col gap-1">
            <FieldLabel htmlFor="oauth_scope" label={localize('com_ui_scope')} />
            <Input id="oauth_scope" placeholder="read write" {...register('auth.oauth_scope')} />
          </div>

          <div className="flex flex-col gap-1">
            <FieldLabel
              id="oauth-token-exchange-method-label"
              htmlFor="oauth-token-exchange-method"
              label={localize('com_ui_token_exchange_method')}
            />
            <Radio
              options={[
                { value: AUTO_TOKEN_EXCHANGE_METHOD, label: localize('com_ui_auto') },
                {
                  value: TokenExchangeMethodEnum.DefaultPost,
                  label: localize('com_ui_default_post_request'),
                },
                {
                  value: TokenExchangeMethodEnum.BasicAuthHeader,
                  label: localize('com_ui_basic_auth_header'),
                },
              ]}
              value={tokenExchangeMethod ?? AUTO_TOKEN_EXCHANGE_METHOD}
              onChange={(value) =>
                setValue(
                  'auth.oauth_token_exchange_method',
                  value === AUTO_TOKEN_EXCHANGE_METHOD
                    ? undefined
                    : (value as TokenExchangeMethodEnum),
                  dirty,
                )
              }
              fullWidth
              wrap
              buttonClassName={WRAP_SEGMENT}
              aria-labelledby="oauth-token-exchange-method-label"
            />
          </div>

          {isEditMode && redirectUri && (
            <div className="flex flex-col gap-1">
              <FieldLabel htmlFor="auth-redirect-uri" label={localize('com_ui_redirect_uri')} />
              <div className="flex items-center gap-2">
                <Input
                  id="auth-redirect-uri"
                  type="text"
                  readOnly
                  value={redirectUri}
                  className="text-text-secondary flex-1 text-xs"
                />
                <TooltipAnchor
                  description={localize('com_ui_copy_link')}
                  render={
                    <Button
                      type="button"
                      variant="outline"
                      size="icon-button-sm"
                      onClick={() => {
                        if (isCopying) return;
                        if (!copyLink(setIsCopying)) return;
                        showToast({ message: localize('com_ui_copied_to_clipboard') });
                      }}
                      aria-label={localize('com_ui_copy_link')}
                    >
                      <MorphIcon icon={isCopying ? CopyCheck : Copy} className="size-4" />
                    </Button>
                  }
                />
              </div>
            </div>
          )}
        </div>
      </Collapse>

      {/* OBO Fields */}
      <Collapse open={authType === AuthTypeEnum.OBO}>
        <div className="flex flex-col gap-1 pt-4">
          <FieldLabel
            htmlFor="obo_scopes"
            label={localize('com_ui_obo_scopes')}
            required={true}
            error={errors.auth?.obo_scopes ? localize('com_ui_field_required') : undefined}
            errorId="obo-scopes-error"
          />
          <Input
            id="obo_scopes"
            placeholder="api://<client-id>/Mcp.Tools.ReadWrite"
            disabled={!canConfigureObo}
            aria-required={true}
            aria-invalid={errors.auth?.obo_scopes ? 'true' : 'false'}
            aria-describedby={
              canConfigureObo ? 'obo-scopes-description' : 'obo-scopes-readonly-description'
            }
            {...register('auth.obo_scopes', {
              required: canConfigureObo && authType === AuthTypeEnum.OBO,
            })}
          />
          {canConfigureObo ? (
            <p id="obo-scopes-description" className="text-text-secondary text-xs">
              {localize('com_ui_obo_scopes_description')}
            </p>
          ) : (
            <p id="obo-scopes-readonly-description" className="text-text-secondary text-xs">
              {localize('com_ui_obo_readonly_no_permission')}
            </p>
          )}
        </div>
      </Collapse>
    </div>
  );
}
