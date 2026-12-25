import { ShieldCheck } from 'lucide-react';
import { EmptyState } from '@librechat/client';
import type { TArtifact } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import useLocalize from '~/hooks/useLocalize';
import Options from './Options';
import Shell from '../Shell';

/** The page of an artifact for someone who manages it without having been given it. */
export default function Managed({
  artifact,
  owner,
  lead,
}: {
  artifact: TArtifact;
  owner?: string;
  lead?: ReactNode;
}) {
  const localize = useLocalize();
  return (
    <Shell
      lead={lead}
      kind={artifact.kind}
      title={artifact.title}
      actions={<Options managed artifact={artifact} />}
    >
      <EmptyState
        icon={ShieldCheck}
        title={
          owner
            ? localize('com_ui_exhibit_made_by', { 0: owner })
            : localize('com_ui_exhibit_managed')
        }
        description={owner ? localize('com_ui_exhibit_managed') : undefined}
      />
    </Shell>
  );
}
