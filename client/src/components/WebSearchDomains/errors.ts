import type { TranslationKeys } from '~/hooks';

const MESSAGES: Record<string, TranslationKeys> = {
  WORKFLOW_CONFLICT: 'com_tspi_web_domains_error_exists',
  VALIDATION_FAILED: 'com_tspi_web_domains_error_invalid',
  invalid_domain: 'com_tspi_web_domains_error_invalid',
  invalid: 'com_tspi_web_domains_error_invalid',
  NOT_FOUND: 'com_tspi_web_domains_error_not_found',
  FORBIDDEN: 'com_tspi_web_domains_error_forbidden',
  forbidden: 'com_tspi_web_domains_error_forbidden',
  VERSION_CONFLICT: 'com_tspi_web_domains_error_changed',
};

/** The message for a failed call, from the problem code the chat server passes on. */
export function webDomainErrorKey(error: unknown): TranslationKeys {
  const code = (error as { response?: { data?: { error?: unknown } } } | undefined)?.response?.data
    ?.error;
  return (typeof code === 'string' && MESSAGES[code]) || 'com_tspi_web_domains_error_generic';
}
