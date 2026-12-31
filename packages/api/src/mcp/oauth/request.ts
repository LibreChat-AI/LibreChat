import type { MCPOptions } from 'librechat-data-provider';

/** A token for one audience, asked for with the standard token exchange (RFC 8693). */
export interface AudienceTarget {
  audience: string;
  resource?: string;
  scopes?: string;
}

/** What a token is made for: the scopes of Entra's on-behalf-of request, or an audience. */
export type ExchangeTarget = string | AudienceTarget;

type OboOptions = NonNullable<Extract<MCPOptions, { obo?: object }>['obo']>;

export function getExchangeTarget(obo: OboOptions): ExchangeTarget {
  if (obo.grant_type == null) return obo.scopes;
  const { audience, resource, scopes } = obo;
  return { audience, ...(resource && { resource }), ...(scopes && { scopes }) };
}

/** For the log. */
export const describeTarget = (target: ExchangeTarget): string =>
  typeof target === 'string' ? `scopes: ${target}` : `audience: ${target.audience}`;

const TOKEN_EXCHANGE = 'urn:ietf:params:oauth:grant-type:token-exchange';
const ACCESS_TOKEN = 'urn:ietf:params:oauth:token-type:access_token';

/** The one place that writes the request, as the grant and its parameters. */
export function createExchangeRequest(
  target: ExchangeTarget,
  accessToken: string,
): [grant: string, parameters: Record<string, string>] {
  if (typeof target === 'string') {
    return [
      'urn:ietf:params:oauth:grant-type:jwt-bearer',
      { scope: target, assertion: accessToken, requested_token_use: 'on_behalf_of' },
    ];
  }
  const { audience, resource, scopes } = target;
  return [
    TOKEN_EXCHANGE,
    {
      audience,
      subject_token: accessToken,
      subject_token_type: ACCESS_TOKEN,
      requested_token_type: ACCESS_TOKEN,
      ...(resource && { resource }),
      ...(scopes && { scope: scopes }),
    },
  ];
}
