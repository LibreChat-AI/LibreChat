import { useLocalize } from '@librechat/client';
import { ErrorTypes, stripLangChainTroubleshootingUrl } from 'librechat-data-provider';
import type { TranslationKeys } from '@librechat/client';
import type { ReactElement, ReactNode } from 'react';
import type { ErrorRendererProps, UnclassifiedErrorProps } from './parts';
import type { ErrorPayload } from '../../core/errors';
import { ErrorBody, ErrorDetails, ErrorWithDetail } from './parts';
import { readObject, readString } from '../../core/errors';
import { useErrorEndpoint } from '../../react/errors';
import { extractJson } from '../../core/json';

function withHeadline(
  headline: string,
  detail?: { label: string; value: string },
): ReactElement | string {
  if (detail == null) {
    return headline;
  }

  return (
    <ErrorBody>
      <div className="min-w-0 wrap-anywhere">{headline}</div>
      <ErrorDetails label={detail.label}>{detail.value}</ErrorDetails>
    </ErrorBody>
  );
}

/**
 * A refusal's explanation. Anthropic reports one under `stop_details`, which the server persists
 * inside `info` with the rest of the stop metadata; a Bedrock content filter reports none. A plain
 * string `info` is read as the explanation too.
 */
function readRefusalExplanation(json: ErrorPayload): string | undefined {
  return (
    readString(json, 'info') ??
    readString(readObject(readObject(json, 'info'), 'stop_details'), 'explanation')
  );
}

/** The copy of a classified LangChain failure, by code. Read on use: the codes come from
 *  `librechat-data-provider`, which a module must not read while it loads. */
function classifiedCopyKey(code: string): TranslationKeys | undefined {
  if (code === ErrorTypes.MODEL_NOT_FOUND) {
    return 'com_error_model_not_found';
  }
  if (code === ErrorTypes.MODEL_RATE_LIMIT) {
    return 'com_error_model_rate_limit';
  }
  return undefined;
}

/** A provider's own message, flat or nested under `error` the way OpenAI-style bodies carry it. */
function readProviderError(json: ErrorPayload | undefined): string | undefined {
  return readString(json, 'error') ?? readString(readObject(json, 'error'), 'message');
}

/** Renders provider-produced failures with identity-aware copy and readable provider details. */
export default function ProviderError({ json, message }: ErrorRendererProps): ReactNode {
  const localize = useLocalize();
  const { provider, model, agentName, runtime } = useErrorEndpoint(message);
  const errorKey = readString(json, 'code') ?? readString(json, 'type');

  if (errorKey === ErrorTypes.REFUSAL) {
    const subject = model ?? (runtime != null ? agentName : undefined);
    const headline =
      subject != null
        ? localize('com_error_refusal', { 0: subject })
        : localize('com_error_refusal_unknown');
    const explanation = readRefusalExplanation(json);
    return explanation == null
      ? headline
      : withHeadline(headline, {
          label: localize('com_error_refusal_reason'),
          value: explanation,
        });
  }

  if (errorKey === ErrorTypes.GOOGLE_ERROR) {
    const headline = localize('com_error_google_error');
    const info = readString(json, 'info');
    return info == null
      ? headline
      : withHeadline(headline, {
          label: localize('com_error_details_provider'),
          value: info,
        });
  }

  if (errorKey === ErrorTypes.INVALID_REQUEST) {
    const headline =
      provider != null
        ? localize('com_error_invalid_request_error', { 0: provider })
        : localize('com_error_invalid_request_error_unknown');
    const detail =
      [readProviderError(json), readString(json, 'message'), readString(json, 'info')]
        .filter((value): value is string => value != null)
        .join('\n\n') || undefined;
    return detail == null
      ? headline
      : withHeadline(headline, {
          label: localize('com_error_details_provider'),
          value: detail,
        });
  }

  /**
   * Classified LangChain failures: a gateway may explain the limit or the model in `info`, often
   * with what to do next (where to ask for budget, which models are allowed), so it stays in view
   * at any length rather than collapsing. The server caps it at `maxProviderErrorChars`.
   */
  const classifiedKey = errorKey != null ? classifiedCopyKey(errorKey) : undefined;
  if (classifiedKey != null) {
    return (
      <ErrorWithDetail
        inline
        headline={localize(classifiedKey)}
        detail={readString(json, 'info')}
        label={localize('com_error_details_provider')}
      />
    );
  }

  if (errorKey === ErrorTypes.NO_SYSTEM_MESSAGES) {
    return provider != null
      ? localize('com_error_no_system_messages', { 0: provider })
      : localize('com_error_no_system_messages_unknown');
  }

  return <UnclassifiedError json={json} text="" message={message} />;
}

/** Fallback for provider prose and payloads whose error code has no localized renderer. */
export function UnclassifiedError({ json, text, message }: UnclassifiedErrorProps): ReactNode {
  const localize = useLocalize();
  const { provider, agentName, runtime } = useErrorEndpoint(message);
  const jsonString = extractJson(text);
  const payloadProse =
    readProviderError(json) ?? readString(json, 'message') ?? readString(json, 'info');
  /**
   * The payload is swapped for its own message rather than dropped: a failed run persists a
   * provider error as `<base message>: <status> <body>`, and the body is where the reason is.
   */
  const withoutPayload =
    jsonString !== '' ? text.replace(jsonString, () => payloadProse ?? '') : text;
  const prose = stripLangChainTroubleshootingUrl(withoutPayload).trim() || payloadProse;
  if (
    prose != null &&
    (/^This turn exceeds the configured (attachment count|total attachment size|extracted document text) limit \(/.test(
      prose,
    ) ||
      /^The attached file ".*" is over the [\d.]+ MB limit for a file sent to this model\./.test(
        prose,
      ))
  ) {
    return (
      <ErrorWithDetail
        headline={localize('com_error_attachment_limit')}
        detail={prose}
        label={localize('com_error_details_attachment')}
      />
    );
  }
  /** A payload that told us nothing usable is its own statement; otherwise name who failed. */
  const actor = provider ?? (runtime != null ? agentName : undefined);
  const neutralKey = runtime === 'a2a' ? 'com_error_a2a_task_failed' : 'com_error_upstream_model';
  const providerHeadline =
    actor != null ? localize('com_error_provider_failed', { 0: actor }) : localize(neutralKey);
  const headline = prose == null && json != null ? localize('com_error_unknown') : providerHeadline;

  return (
    <ErrorWithDetail
      headline={headline}
      detail={prose}
      label={localize('com_error_details_provider')}
    />
  );
}
