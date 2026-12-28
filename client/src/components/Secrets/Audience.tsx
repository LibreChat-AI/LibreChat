import { Laptop, Users } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { AgentSecretAudience } from 'librechat-data-provider';
import { useLocalize } from '~/hooks';
import { Note } from './parts';

function useAudience({ public: isPublic, users, groups, roles }: AgentSecretAudience): string {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  if (isPublic) return localize('com_ui_secret_audience_public');
  const counted = [
    users > 0 && localize('com_ui_secret_audience_people', { count: users }),
    groups > 0 && localize('com_ui_secret_audience_groups', { count: groups }),
    roles > 0 && localize('com_ui_secret_audience_roles', { count: roles }),
  ].filter((text): text is string => typeof text === 'string');
  if (counted.length === 0) return localize('com_ui_secret_audience_public');
  const list = new Intl.ListFormat(i18n.resolvedLanguage ?? i18n.language, { type: 'conjunction' });
  return localize('com_ui_secret_audience', { 0: list.format(counted) });
}

/** Whose runs use the saved values, and that other people's own computers do not. */
export default function Audience({ audience }: { audience: AgentSecretAudience }) {
  const localize = useLocalize();
  return (
    <div className="flex flex-col gap-1.5">
      <Note icon={Users}>{useAudience(audience)}</Note>
      <Note icon={Laptop}>{localize('com_ui_secret_own_computers')}</Note>
    </div>
  );
}
