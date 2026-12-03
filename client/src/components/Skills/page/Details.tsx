import { useId, useState } from 'react';
import { format } from 'date-fns';
import { Check, Copy } from 'lucide-react';
import { Button, TooltipAnchor, useToastContext } from '@librechat/client';
import type { TSkill } from 'librechat-data-provider';
import { Disclosure, RowHead, Rows, Section } from '~/components/Workspace/Page/Section';
import { useAuthContext, useLocalize } from '~/hooks';

const date = (value?: string) => (value ? format(new Date(value), 'MMM d, yyyy') : null);

/** Where the skill came from and where it stands: who wrote it, when, which version is
 *  stored, and the ID that other tools refer to it by. */
export default function Details({
  skill,
  collapsible = false,
}: {
  skill: TSkill;
  /** Folded under its heading until asked for, as in a dialog where the form comes first. */
  collapsible?: boolean;
}) {
  const localize = useLocalize();
  const { user } = useAuthContext();
  const { showToast } = useToastContext();
  const idButton = useId();
  const [copied, setCopied] = useState(false);

  const author = skill.author === user?.id ? localize('com_ui_you') : skill.authorName;
  const rows: Array<[string, string | null | undefined]> = [
    [localize('com_ui_skill_detail_author'), author],
    [localize('com_ui_created'), date(skill.createdAt)],
    [localize('com_ui_skill_detail_updated'), date(skill.updatedAt)],
    [
      localize('com_ui_skill_detail_version'),
      localize('com_ui_skill_version', { 0: String(skill.version) }),
    ],
    [
      localize('com_ui_skill_detail_visibility'),
      skill.isPublic === true ? localize('com_ui_skill_sr_public') : null,
    ],
  ];

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(skill._id);
      setCopied(true);
      showToast({ message: localize('com_ui_skill_id_copied'), status: 'success' });
      setTimeout(() => setCopied(false), 1500);
    } catch {
      showToast({ message: localize('com_ui_copy_failed'), status: 'error' });
    }
  };

  const rowsNode = (
    <Rows>
      {rows
        .filter(([, value]) => value != null && value !== '')
        .map(([label, value]) => (
          <RowHead key={label} label={label}>
            <span className="text-text-secondary min-w-0 truncate text-sm">{value}</span>
          </RowHead>
        ))}
      <RowHead id={idButton} label={localize('com_ui_skill_detail_id')}>
        <TooltipAnchor
          description={skill._id}
          render={
            <Button
              type="button"
              variant="quiet"
              size="compact"
              onClick={copy}
              aria-label={localize('com_ui_skill_id_copy')}
              /* The button's padding would leave the icon short of the edge the values above
                   end on; pulling it back by that padding lines them up. */
              className="-me-2.5 max-w-full"
            >
              <code className="min-w-0 truncate font-mono text-xs">{skill._id}</code>
              {copied ? (
                <Check className="text-status-success size-3.5" aria-hidden="true" />
              ) : (
                <Copy className="size-3.5" aria-hidden="true" />
              )}
            </Button>
          }
        />
      </RowHead>
    </Rows>
  );
  if (collapsible) {
    return (
      <Disclosure
        title={localize('com_ui_details')}
        summary={localize('com_ui_skill_version', { 0: String(skill.version) })}
      >
        {rowsNode}
      </Disclosure>
    );
  }
  return <Section title={localize('com_ui_details')}>{rowsNode}</Section>;
}
