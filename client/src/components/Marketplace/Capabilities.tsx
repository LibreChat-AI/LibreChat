import { ShieldCheck } from 'lucide-react';
import { EmptyState, Chip } from '@librechat/client';
import type { ListingCapability } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import type { CapabilityRow } from './meta';
import { describeCapabilities } from './meta';
import { useLocalize } from '~/hooks';

const GROUPS: Array<{ id: CapabilityRow['group']; title: TranslationKeys }> = [
  { id: 'hosts', title: 'com_marketplace_cap_hosts' },
  { id: 'tools', title: 'com_marketplace_cap_tools' },
  { id: 'behavior', title: 'com_marketplace_cap_behavior' },
  { id: 'credentials', title: 'com_marketplace_cap_creds' },
];

/** What an approved version can do, grouped; hosts and the OAuth host sit together. */
export default function Capabilities({
  capabilities,
  added = [],
}: {
  capabilities: ListingCapability[];
  /** Capabilities the approved version did not have; each is marked as new. */
  added?: ListingCapability[];
}) {
  const localize = useLocalize();
  const rows = describeCapabilities(capabilities);
  if (rows.length === 0) {
    return <EmptyState icon={ShieldCheck} title={localize('com_marketplace_cap_none')} />;
  }
  return (
    <div className="flex flex-col gap-3">
      {GROUPS.map(({ id, title }) => {
        const group = rows.filter((row) => row.group === id);
        return group.length === 0 ? null : (
          <div key={id}>
            <h4 className="text-text-secondary mb-1 text-xs">{localize(title)}</h4>
            <ul className="text-text-primary flex flex-col gap-1 text-sm">
              {group.map((row) => (
                /* The New mark follows the text and wraps with it, never indented under it. */
                <li key={row.id} className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="wrap-anywhere">{localize(row.key, { 0: row.value ?? '' })}</span>
                  {added.includes(row.id as ListingCapability) && (
                    <Chip tone="info">{localize('com_marketplace_cap_new')}</Chip>
                  )}
                </li>
              ))}
            </ul>
          </div>
        );
      })}
    </div>
  );
}
