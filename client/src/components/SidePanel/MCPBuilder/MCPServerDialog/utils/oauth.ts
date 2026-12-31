import pick from 'lodash/pick';
import type { MCPOptions, TokenExchangeMethodEnum } from 'librechat-data-provider';

interface OAuthFormConfig {
  auth_type: string;
  oauth_client_id?: string;
  oauth_client_secret?: string;
  oauth_authorization_url?: string;
  oauth_token_url?: string;
  oauth_scope?: string;
  oauth_token_exchange_method?: TokenExchangeMethodEnum;
}

export function getOAuthConfig(
  auth: OAuthFormConfig,
  stored?: MCPOptions['oauth'],
): NonNullable<MCPOptions['oauth']> | undefined {
  if (auth.auth_type !== 'oauth') {
    return undefined;
  }

  // Keep the user-managed options this form does not edit. Never copy a stored secret.
  const clientId = auth.oauth_client_id?.trim() || stored?.client_id;
  const oauth: NonNullable<MCPOptions['oauth']> = {
    ...pick(stored, [
      'redirect_uri',
      'registration_token_endpoint_auth_method',
      'grant_types_supported',
      'token_endpoint_auth_methods_supported',
      'response_types_supported',
      'code_challenge_methods_supported',
      'skip_code_challenge_check',
      'revocation_endpoint',
      'revocation_endpoint_auth_methods_supported',
    ]),
    ...(clientId && { client_id: clientId }),
    ...(auth.oauth_client_secret && { client_secret: auth.oauth_client_secret }),
    ...(auth.oauth_authorization_url && { authorization_url: auth.oauth_authorization_url }),
    ...(auth.oauth_token_url && { token_url: auth.oauth_token_url }),
    ...(auth.oauth_scope && { scope: auth.oauth_scope }),
    ...(auth.oauth_token_exchange_method && {
      token_exchange_method: auth.oauth_token_exchange_method,
    }),
  };

  return stored || Object.keys(oauth).length > 0 ? oauth : undefined;
}
