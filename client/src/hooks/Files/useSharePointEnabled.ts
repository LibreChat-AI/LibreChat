import { useGetStartupConfig } from '~/data-provider';
import { useAuthContext } from '~/hooks/AuthContext';

/**
 * Whether this user can pick files from SharePoint. The picker's token is exchanged on behalf of
 * the user's own Entra ID sign-in, so it takes the picker switched on with a site, OpenID token
 * reuse, and a user signed in through OpenID; without all of them the picker cannot open.
 */
export default function useSharePointEnabled(): boolean {
  const { user } = useAuthContext();
  const { data: config } = useGetStartupConfig();
  return (
    config?.sharePointFilePickerEnabled === true &&
    !!config.sharePointBaseUrl &&
    config.openidReuseTokens === true &&
    user?.provider === 'openid'
  );
}
