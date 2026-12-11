import { Chip } from '@librechat/client';
import type { TListingRequirement } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import type { Dependency } from './meta';
import { readDependencies } from './meta';
import { useLocalize } from '~/hooks';

const STATUS: Record<
  NonNullable<Dependency['status']>,
  [TranslationKeys, 'success' | 'info' | 'warning']
> = {
  installed: ['com_marketplace_dep_installed', 'success'],
  installable: ['com_marketplace_dep_installable', 'info'],
  unavailable: ['com_marketplace_dep_unavailable', 'warning'],
};

/**
 * What a listing needs first. The install status the server returns says where each one stands
 * for the caller (installed, installable or unavailable); without it only the listing's own
 * `requires` is shown.
 */
export default function Dependencies({
  requires,
  requirements,
}: {
  requires: Array<Record<string, unknown>>;
  requirements?: TListingRequirement[];
}) {
  const localize = useLocalize();
  const items = readDependencies(requires).map((dep): Dependency => {
    const resolved = requirements?.find((item) => item.listingId === dep.listingId);
    return resolved == null
      ? dep
      : {
          ...dep,
          name: resolved.name ?? dep.name,
          minVersion: resolved.minVersion,
          status: resolved.state,
        };
  });
  if (items.length === 0) {
    return <p className="text-text-secondary text-sm">{localize('com_marketplace_dep_none')}</p>;
  }
  return (
    <ul className="flex flex-col gap-2">
      {items.map((dep) => (
        <li key={dep.listingId} className="flex flex-wrap items-center gap-2 text-sm">
          <span className="text-text-primary min-w-0 break-words">
            {dep.name ?? localize('com_marketplace_dep_hidden')}
          </span>
          <span className="text-text-tertiary text-xs">
            {localize('com_marketplace_dep_min', { 0: String(dep.minVersion) })}
          </span>
          {dep.status != null && (
            <Chip tone={STATUS[dep.status][1]}>{localize(STATUS[dep.status][0])}</Chip>
          )}
        </li>
      ))}
    </ul>
  );
}
