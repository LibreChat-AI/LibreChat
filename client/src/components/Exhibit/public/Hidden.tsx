import { ErrorCard } from '@librechat/client';
import type { TArtifactVersionRef } from 'librechat-data-provider';
import { retryAction, useQueryFailure } from '~/hooks/useLoadFailure';
import { useArtifactHiddenQuery } from '~/data-provider/Exhibits';
import useLocalize from '~/hooks/useLocalize';
import reveal from '../live/reveal';

const REASONS = {
  no_link: 'com_ui_exhibit_public_hidden_no_link',
  not_shared: 'com_ui_exhibit_public_hidden_not_shared',
  other_version: 'com_ui_exhibit_public_hidden_other_version',
} as const;

/**
 * The artifacts inside a page that visitors will not see. It speaks of the link that this person
 * would save: what one shows depends on the rights of whoever has saved it last.
 */
export default function Hidden({
  artifactId,
  version,
}: {
  artifactId: string;
  version: TArtifactVersionRef;
}) {
  const localize = useLocalize();
  const query = useArtifactHiddenQuery(artifactId, version);
  const failure = useQueryFailure(query, `${artifactId}:${version}`);
  const { data } = query;
  return (
    <div aria-live="polite" className="text-text-secondary space-y-2 text-sm">
      {failure && (
        <ErrorCard
          inline
          message={localize('com_ui_exhibit_public_hidden_failed')}
          manualRetryFailed={failure.manualRetryFailed}
          action={retryAction(failure, localize('com_ui_retry'))}
        />
      )}
      {data && data.places.length > 0 && (
        <>
          <p>{localize('com_ui_exhibit_public_hidden')}</p>
          <ul className="mt-1 list-disc ps-5">
            {data.places.map(({ name, title, reason }) => (
              <li key={name} className="wrap-anywhere">
                <bdi className="text-text-primary">{reveal(title ?? name)}</bdi>
                {': '}
                {localize(REASONS[reason])}
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
