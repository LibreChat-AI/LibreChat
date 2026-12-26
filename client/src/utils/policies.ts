import { isSafeLinkUrl, resolveLocalizedString } from 'librechat-data-provider';
import type { LocalizedLocaleInput, LocalizedStringInput } from 'librechat-data-provider';

/**
 * The policy links a deployment published, as the surfaces that render them
 * agree to read it. `externalUrl` is an optional string or locale-keyed map, so
 * an operator can leave it blank; a blank one is not a published policy, because
 * rendered as a link it points back at the page the reader is on and names a
 * document that does not exist. Nor is one that is not an http(s), `mailto:`,
 * `tel:` or relative URL: rendered as a link, a `javascript:` or `data:` URL
 * runs script on the page that shows it, the sign-in page included. The server
 * refuses to store or serve one; this check also covers a server that predates
 * it.
 */
export function publishedPolicyUrl(
  externalUrl?: LocalizedStringInput,
  lang?: LocalizedLocaleInput,
): string | undefined {
  if (externalUrl == null) {
    return undefined;
  }
  const resolved =
    typeof externalUrl === 'string' ? externalUrl : resolveLocalizedString(externalUrl, lang);
  const url = resolved.trim();
  return url !== '' && isSafeLinkUrl(url) ? url : undefined;
}

export function resolvePolicyText(
  value?: LocalizedStringInput | string[] | null,
  lang?: LocalizedLocaleInput,
): string | undefined {
  if (value == null) {
    return undefined;
  }
  if (Array.isArray(value)) {
    return value.join('\n');
  }
  if (typeof value === 'string') {
    return value;
  }
  const resolved = resolveLocalizedString(value, lang);
  return resolved === '' ? undefined : resolved;
}

type PolicySource = {
  interface?: {
    privacyPolicy?: { externalUrl?: LocalizedStringInput };
    termsOfService?: { externalUrl?: LocalizedStringInput; modalAcceptance?: boolean };
  };
};

export function policyUrls(
  startupConfig: PolicySource | null | undefined,
  lang?: LocalizedLocaleInput,
) {
  return {
    privacyPolicyUrl: publishedPolicyUrl(
      startupConfig?.interface?.privacyPolicy?.externalUrl,
      lang,
    ),
    termsOfServiceUrl: publishedPolicyUrl(
      startupConfig?.interface?.termsOfService?.externalUrl,
      lang,
    ),
  };
}

/** Whether the deployment published anything to consent to by continuing. The
 *  auth layout reads this to choose between the consent and its footer bar, so
 *  the two cannot disagree about whether the sentence is on the screen.
 *
 *  A deployment that asks for the terms to be accepted in a modal has its own
 *  explicit acceptance after sign-in (`routes/Root.tsx`), so a sentence saying
 *  the reader already agreed by continuing would contradict the dialog it is
 *  about to show; those screens keep the bare links they always had. */
export function hasPublishedPolicies(
  startupConfig: PolicySource | null | undefined,
  lang?: LocalizedLocaleInput,
): boolean {
  if (startupConfig?.interface?.termsOfService?.modalAcceptance === true) {
    return false;
  }
  const { privacyPolicyUrl, termsOfServiceUrl } = policyUrls(startupConfig, lang);
  return privacyPolicyUrl != null || termsOfServiceUrl != null;
}
