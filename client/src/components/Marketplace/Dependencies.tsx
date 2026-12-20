import { PackageOpen } from 'lucide-react';
import { EmptyState, Chip } from '@librechat/client';
import type { TListingRequirement } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import type { Dependency } from './meta';
import { readDependencies, describeCapabilities } from './meta';
import { useLocalize } from '~/hooks';

const STATUS: Record<
  NonNullable<Dependency['status']>,
  [TranslationKeys, 'success' | 'info' | 'warning']
> = {
  installed: ['com_marketplace_dep_installed', 'success'],
  installable: ['com_marketplace_dep_installable', 'info'],
  unavailable: ['com_marketplace_dep_unavailable', 'warning'],
};

/** A skill the install also switches on says so, since it then applies across the user's chats. */
const ACTIVATES: Partial<Record<NonNullable<Dependency['status']>, TranslationKeys>> = {
  installed: 'com_marketplace_dep_turn_on',
  installable: 'com_marketplace_dep_install_on',
};

/**
 * What a listing needs first. The install status the server returns says where each one stands
 * for the caller (installed, installable or unavailable), what each may do, and which skills the
 * install switches on; without it only the listing's own `requires` is shown.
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
          activates: resolved.activates === true,
          capabilities: resolved.capabilities,
        };
  });
  if (items.length === 0) {
    return <EmptyState icon={PackageOpen} title={localize('com_marketplace_dep_none')} />;
  }
  return (
    <ul className="flex flex-col gap-2">
      {items.map((dep) => {
        const label = dep.status != null && dep.activates ? ACTIVATES[dep.status] : undefined;
        const rows = describeCapabilities(dep.capabilities);
        return (
          <li key={dep.listingId} className="flex flex-col gap-1 text-sm">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-text-primary min-w-0 break-words">
                {dep.name ?? localize('com_marketplace_dep_hidden')}
              </span>
              <span className="text-text-tertiary text-xs">
                {localize('com_marketplace_dep_min', { 0: String(dep.minVersion) })}
              </span>
              {dep.status != null && (
                <Chip tone={STATUS[dep.status][1]}>{localize(label ?? STATUS[dep.status][0])}</Chip>
              )}
            </div>
            {rows.length > 0 && (
              <ul className="text-text-secondary flex flex-col gap-0.5 text-xs">
                {rows.map((row) => (
                  <li key={row.id} className="wrap-anywhere">
                    {localize(row.key, { 0: row.value ?? '' })}
                  </li>
                ))}
              </ul>
            )}
          </li>
        );
      })}
    </ul>
  );
}
