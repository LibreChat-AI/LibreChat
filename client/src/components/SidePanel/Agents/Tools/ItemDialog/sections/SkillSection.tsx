import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import type { SkillItem } from '../../items/types';
import SkillMarkdownRenderer from '~/components/Skills/display/SkillMarkdownRenderer';
import { useWorkspace } from '~/components/Workspace/presentation';
import { parseFrontmatter } from '~/components/Skills/utils';
import { useGetSkillByIdQuery } from '~/data-provider';
import { useAuthContext, useLocalize } from '~/hooks';
import Loading from '~/components/Channels/Loading';
import { ErrorCard } from '~/components/ui';
import AgentSkills from '../../AgentSkills';
import Group from '../../../Builder/Group';

interface Props {
  item: SkillItem;
  /** Inside the skills picker, whose additions assume Selected, so the mode is not offered there. */
  nested?: boolean;
}

const NO_KEYS = new Set<string>();

/** Who wrote the skill and when, its instructions (the SKILL.md body, fetched on open since
 *  list rows carry only a summary), and in the panel the agent's skill settings. */
export default function SkillSection({ item, nested = false }: Props) {
  const localize = useLocalize();
  const workspace = useWorkspace();
  const { user } = useAuthContext();
  const { i18n } = useTranslation();
  const skill = useGetSkillByIdQuery(item.skill._id);
  const body = useMemo(
    () => parseFrontmatter(skill.data?.body ?? '', NO_KEYS).body.trim(),
    [skill.data?.body],
  );
  const { author, authorName } = item.skill;
  let byline = '';
  if (author === user?.id) {
    byline = localize('com_ui_skill_by_you');
  } else if (authorName) {
    byline = localize('com_ui_skill_by', { 0: authorName });
  }

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col">
        {byline && <span className="text-text-primary text-sm">{byline}</span>}
        {item.skill.updatedAt && (
          <span className="text-text-secondary text-xs">
            {localize('com_ui_skill_updated_on', {
              0: new Date(item.skill.updatedAt).toLocaleDateString(
                i18n.resolvedLanguage ?? i18n.language,
                {
                  month: 'short',
                  day: 'numeric',
                },
              ),
            })}
          </span>
        )}
      </div>
      <Group title={localize('com_ui_instructions')}>
        {skill.isLoading && <Loading />}
        {skill.isError && (
          <ErrorCard
            message={localize('com_ui_skill_content_error')}
            action={{ label: localize('com_ui_retry'), onClick: () => void skill.refetch() }}
          />
        )}
        {body && (
          <div className="border-border-light bg-surface-secondary max-h-80 overflow-y-auto rounded-xl border px-4 py-3">
            <SkillMarkdownRenderer
              content={body}
              skillId={item.skill._id}
              currentFilePath="SKILL.md"
            />
          </div>
        )}
      </Group>
      {/* The page sets the same thing in its own Skills row. */}
      {!workspace && !nested && <AgentSkills />}
    </div>
  );
}
