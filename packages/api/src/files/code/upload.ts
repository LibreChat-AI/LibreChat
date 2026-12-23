import { Constants } from '@librechat/agents';
import { AuthType } from 'librechat-data-provider';
import { CodeUploadsNotConfiguredError } from '../upload/errors';

/** A resolved default route can already contain the SDK's implicit hosted URL. */
export function getCodeUploadBaseUrl(baseUrl: string, env: NodeJS.ProcessEnv): string {
  const url = baseUrl.trim().replace(/\/+$/, '');
  const key = env.LIBRECHAT_CODE_API_KEY?.trim();
  if (
    !url ||
    (url === Constants.OFFICIAL_CODE_BASEURL &&
      !env.LIBRECHAT_CODE_BASEURL?.trim() &&
      (!key || key === AuthType.USER_PROVIDED))
  ) {
    throw new CodeUploadsNotConfiguredError();
  }
  return url;
}
