import type { RunGrantView } from 'librechat-data-provider';
import { useLocalize } from '~/hooks';

/** What becomes of a grant made for `hours`: renewed whenever its owner signs in, or ended. */
export default function RenewalNote({
  id,
  hours,
  offer,
}: {
  id?: string;
  hours: number;
  offer: NonNullable<RunGrantView['offer']>;
}) {
  const localize = useLocalize();
  if (offer.renewsFromHours == null) return null;
  return (
    <p id={id} className="text-text-secondary text-xs">
      {hours >= offer.renewsFromHours
        ? localize('com_ui_schedule_consent_renews')
        : localize('com_ui_schedule_consent_ends', { 0: offer.renewsFromHours })}
    </p>
  );
}
