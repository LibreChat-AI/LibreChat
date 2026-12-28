import { useLocalize } from '@librechat/client';
import type { filterPiiStarterPatternSchema } from 'librechat-data-provider';
import type { TranslationKeys } from '@librechat/client';
import type { ReactNode } from 'react';
import type { ErrorRendererProps } from './parts';
import { readString } from '../../core/errors';
import { ErrorWithDetail } from './parts';

type RuleKeys = Record<ReturnType<typeof filterPiiStarterPatternSchema.parse>, TranslationKeys>;

const ruleKeys: RuleKeys = {
  sk_prefix: 'com_error_filter_sk_prefix',
  bearer_header: 'com_error_filter_bearer_header',
  api_key_header: 'com_error_filter_api_key_header',
  email_address: 'com_error_filter_email_address',
  phone_international: 'com_error_filter_phone',
  phone_north_america: 'com_error_filter_phone',
  payment_card: 'com_error_filter_payment_card',
  iban: 'com_error_filter_iban',
  us_ssn: 'com_error_filter_us_ssn',
  private_key: 'com_error_filter_private_key',
  aws_access_key: 'com_error_filter_aws_access_key',
  github_token: 'com_error_filter_github_token',
  slack_token: 'com_error_filter_slack_token',
  json_web_token: 'com_error_filter_json_web_token',
};
const names = new Map<string, TranslationKeys>(Object.entries(ruleKeys));

/** The rule of a refusal because `redact` had to replace something and could not. */
const UNPROTECTED = 'private-text';

/**
 * A turn content protection refused, before it was sent or once its run had started. It says what was found in the reader's language: a built-in
 * rule by its translated name, a custom one by the name its operator gave it. The server's own
 * sentence stands in where it names neither, as an older server or another kind of failure does.
 */
export default function FilterError({ json }: ErrorRendererProps): ReactNode {
  const localize = useLocalize();
  const rule = readString(json, 'rule');
  const key = rule == null ? undefined : names.get(rule);
  const found = key == null ? readString(json, 'label') : localize(key);

  let detail = readString(json, 'message');
  if (rule === UNPROTECTED) {
    detail = localize('com_error_filter_unprotected');
  } else if (found != null) {
    detail = localize('com_error_filter_found', { 0: found });
  }

  return (
    <ErrorWithDetail
      headline={localize(
        json?.started === true
          ? 'com_ui_response_content_filtered'
          : 'com_error_content_filter_block',
      )}
      detail={detail}
      label={localize('com_error_details_filter')}
    />
  );
}
