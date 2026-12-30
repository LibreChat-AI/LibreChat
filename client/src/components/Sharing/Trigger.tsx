import { forwardRef } from 'react';
import { EarthIcon, Share2, UserRound, Users } from 'lucide-react';
import { Button, Skeleton, TooltipAnchor } from '@librechat/client';
import type { ComponentPropsWithoutRef } from 'react';
import type { LucideIcon } from 'lucide-react';
import type { TranslationKeys } from '~/hooks';
import type { Audience } from './audience';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

/** The short word on the button, and the sentence its name and tooltip say. */
const AUDIENCES: Record<
  Audience,
  { icon: LucideIcon; label: TranslationKeys; detail?: TranslationKeys }
> = {
  you: { icon: UserRound, label: 'com_ui_share_you', detail: 'com_ui_share_only_you' },
  owner: { icon: UserRound, label: 'com_ui_share_owner', detail: 'com_ui_share_only_owner' },
  some: { icon: Users, label: 'com_ui_shared', detail: 'com_ui_share_some' },
  everyone: { icon: EarthIcon, label: 'com_ui_share_all_users', detail: 'com_ui_share_everyone' },
  linked: {
    icon: EarthIcon,
    label: 'com_ui_exhibit_public_mark',
    detail: 'com_ui_exhibit_public_mark_info',
  },
  shared: { icon: Users, label: 'com_ui_shared', detail: 'com_ui_shared' },
  unsaid: { icon: Share2, label: 'com_ui_share' },
};

/** Opens a share dialog and names who has access. Without an `audience` it is still loading. */
const Trigger = forwardRef<
  HTMLButtonElement,
  Omit<ComponentPropsWithoutRef<typeof Button>, 'title'> & {
    title: string;
    audience?: Audience;
    compact?: boolean;
    showPeople?: boolean;
    people?: number;
  }
>(function Trigger(
  { title, audience, compact = false, showPeople, people, className, ...props },
  ref,
) {
  const localize = useLocalize();
  const shown = audience && AUDIENCES[audience];
  const Icon = showPeople ? Share2 : (shown?.icon ?? Share2);
  const audienceLabel = shown?.detail && localize(shown.detail);
  const detail =
    people == null
      ? audienceLabel
      : [
          audienceLabel,
          localize(people === 1 ? 'com_agents_people_one' : 'com_agents_people', { count: people }),
        ]
          .filter(Boolean)
          .join(', ');
  return (
    <TooltipAnchor
      description={detail ? `${localize('com_ui_share')}: ${detail}` : localize('com_ui_share')}
      render={
        <Button
          size="sm"
          type="button"
          variant={compact ? 'ghost' : 'outline'}
          {...props}
          ref={ref}
          aria-label={detail ? `${title}: ${detail}` : title}
          className={cn(!compact && 'h-9', className)}
        >
          <Icon className="size-4 shrink-0" aria-hidden="true" />
          {shown ? (
            <span className="max-w-28 truncate">{people ?? localize(shown.label)}</span>
          ) : (
            <Skeleton className="h-3 w-12" />
          )}
        </Button>
      }
    />
  );
});

export default Trigger;
