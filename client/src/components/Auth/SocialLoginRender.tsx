import {
  GoogleIcon,
  FacebookIcon,
  OpenIDIcon,
  GithubIcon,
  DiscordIcon,
  AppleIcon,
  SamlIcon,
} from '@librechat/client';
import type { TStartupConfig } from 'librechat-data-provider';
import type { ComponentType } from 'react';
import type { TranslationKeys } from '~/hooks';
import PasskeySignIn from './PasskeySignIn';
import SocialButton from './SocialButton';
import { useLocalize } from '~/hooks';

type Provider = {
  enabled?: boolean;
  Icon: ComponentType;
  label: string;
  /** The brand alone, for the grid. Absent for a provider the deployment named itself, whose
   *  label is the only name it has, so it keeps a full row. */
  name?: string;
  imageUrl?: string;
};

/** From this many providers on, the built-in ones share a two-column grid. */
const GRID_FROM = 5;

type BuiltIn = {
  flag: keyof TStartupConfig;
  Icon: ComponentType;
  key: TranslationKeys;
  name: string;
};

const builtIn: Record<string, BuiltIn | undefined> = {
  discord: {
    flag: 'discordLoginEnabled',
    Icon: DiscordIcon,
    key: 'com_auth_discord_login',
    name: 'Discord',
  },
  facebook: {
    flag: 'facebookLoginEnabled',
    Icon: FacebookIcon,
    key: 'com_auth_facebook_login',
    name: 'Facebook',
  },
  github: {
    flag: 'githubLoginEnabled',
    Icon: GithubIcon,
    key: 'com_auth_github_login',
    name: 'GitHub',
  },
  google: {
    flag: 'googleLoginEnabled',
    Icon: GoogleIcon,
    key: 'com_auth_google_login',
    name: 'Google',
  },
  apple: {
    flag: 'appleLoginEnabled',
    Icon: AppleIcon,
    key: 'com_auth_apple_login',
    name: 'Apple',
  },
};

/**
 * The ways in other than the email form: a passkey and each configured identity provider, in
 * the configured order, separated from the preceding form when present.
 */
function SocialLoginRender({
  startupConfig,
  /** Passkeys sign an existing account in, so they are offered on login only. */
  showPasskey = false,
  includeOpenId = false,
  hasForm = false,
}: {
  startupConfig: TStartupConfig | null | undefined;
  showPasskey?: boolean;
  includeOpenId?: boolean;
  hasForm?: boolean;
}) {
  const localize = useLocalize();

  if (!startupConfig) {
    return null;
  }

  const provider = (id: string): Provider | undefined => {
    const known = builtIn[id];
    if (known) {
      return {
        enabled: startupConfig[known.flag] === true,
        Icon: known.Icon,
        label: localize(known.key),
        name: known.name,
      };
    }
    if (id === 'openid') {
      return {
        enabled: startupConfig.openidLoginEnabled,
        Icon: OpenIDIcon,
        label: startupConfig.openidLabel,
        imageUrl: startupConfig.openidImageUrl,
      };
    }
    if (id === 'saml') {
      return {
        enabled: startupConfig.samlLoginEnabled,
        Icon: SamlIcon,
        label: startupConfig.samlLabel || localize('com_auth_saml_login'),
        name: startupConfig.samlLabel ? undefined : 'SAML',
        imageUrl: startupConfig.samlImageUrl,
      };
    }
    return undefined;
  };

  const passkeyEnabled = showPasskey && startupConfig.passkeyLoginEnabled === true;
  const listed =
    startupConfig.socialLoginEnabled === true ? (startupConfig.socialLogins ?? []) : [];
  /** An automatic provider can be the only way in, even when omitted from the social list. */
  const ids = includeOpenId && !listed.includes('openid') ? ['openid', ...listed] : listed;
  const providers = ids.flatMap((id) => {
    const entry = provider(id);
    return entry?.enabled ? [{ id, ...entry }] : [];
  });

  if (!passkeyEnabled && providers.length === 0) {
    return null;
  }

  const grid = providers.length >= GRID_FROM;
  /** In configured order: a provider with a custom label takes a full row, and each run of
   *  providers between such rows shares a two-column grid. */
  const blocks = providers.reduce<Array<typeof providers>>((all, entry) => {
    const last = all[all.length - 1];
    const cell = grid && entry.name != null;
    if (cell && last != null && last[0].name != null) {
      last.push(entry);
      return all;
    }
    all.push([entry]);
    return all;
  }, []);

  const button = ({ id, Icon, label, name, imageUrl }: (typeof providers)[number]) => (
    <SocialButton
      key={id}
      id={id}
      enabled
      serverDomain={startupConfig.serverDomain}
      oauthPath={id}
      Icon={Icon}
      imageUrl={imageUrl}
      label={label}
      name={grid ? name : undefined}
    />
  );

  return (
    <>
      {hasForm && (
        <p className="text-text-tertiary text-1xs text-center">{localize('com_auth_or')}</p>
      )}
      <div className="flex w-full flex-col gap-2.5">
        <PasskeySignIn enabled={passkeyEnabled} />
        {blocks.map((block) =>
          grid && block[0].name != null ? (
            <div key={block[0].id} className="grid grid-cols-2 gap-2.5">
              {block.map(button)}
            </div>
          ) : (
            block.map(button)
          ),
        )}
      </div>
    </>
  );
}

export default SocialLoginRender;
