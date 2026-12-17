import { AuthType } from 'librechat-data-provider';
import { Constants, getCodeBaseURL } from '@librechat/agents';

/** A resolved default route can already contain the SDK's implicit hosted URL. */
export function getCodeUploadBaseUrl(route?: string): string {
  const url = (route ?? getCodeBaseURL()).trim().replace(/\/+$/, '');
  const key = process.env.LIBRECHAT_CODE_API_KEY?.trim();
  if (
    !url ||
    (url === Constants.OFFICIAL_CODE_BASEURL &&
      !process.env.LIBRECHAT_CODE_BASEURL?.trim() &&
      (!key || key === AuthType.USER_PROVIDED))
  ) {
    throw new Error('Configure LIBRECHAT_CODE_BASEURL or LIBRECHAT_CODE_API_KEY for code uploads.');
  }
  return url;
}
