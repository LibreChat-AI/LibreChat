import { useState } from 'react';
import { Pin } from 'lucide-react';
import { useSearchParams } from 'react-router-dom';
import { EmptyState, SectionIcons } from '@librechat/client';
import type { TSkillSummary } from 'librechat-data-provider';
import { useWorkspace } from '~/components/Workspace/presentation';
import { TileGrid, Tile } from '~/components/Workspace/Tile';
import { skillHref } from '~/components/Skills/utils/links';
import { VirtualGrid } from '~/components/ui';
import SkillListItem from './SkillListItem';
import { useLocalize } from '~/hooks';

interface SkillListProps {
  skills: TSkillSummary[];
  activeSkillId?: string;
  isFiltered?: boolean;
}

/** Flat skill list. Active/inactive toggling lives in the detail view. */
export default function SkillList({ skills, activeSkillId, isFiltered = false }: SkillListProps) {
  const localize = useLocalize();
  const workspace = useWorkspace();
  const [searchParams] = useSearchParams();
  const activeFile = searchParams.get('file');
  const [expandedSkillId, setExpandedSkillId] = useState<string | null>(activeSkillId ?? null);

  if (skills.length === 0 && isFiltered) {
    return (
      <EmptyState
        icon={SectionIcons.skills}
        title={localize('com_ui_no_results_found')}
        description={localize('com_ui_no_skills_match')}
      />
    );
  }

  if (skills.length === 0) {
    return (
      <EmptyState
        icon={SectionIcons.skills}
        title={localize('com_ui_skills_empty')}
        description={localize('com_ui_skills_empty_hint')}
      />
    );
  }

  if (workspace) {
    return (
      <TileGrid label={localize('com_ui_skills')}>
        {skills.map((skill) => (
          <Tile
            key={skill._id}
            icon={SectionIcons.skills}
            title={skill.name}
            description={skill.description}
            singleLine={true}
            to={skillHref(true, skill._id)}
            badge={
              skill.alwaysApply ? (
                <Pin
                  className="text-status-info mt-0.5 size-4 shrink-0"
                  aria-label={localize('com_ui_skills_always_apply_pin_title')}
                />
              ) : undefined
            }
          />
        ))}
      </TileGrid>
    );
  }

  return (
    <VirtualGrid label={localize('com_ui_skills')} gap={1} estimateSize={36}>
      {skills.map((skill) => (
        <SkillListItem
          key={skill._id}
          skill={skill}
          isActive={skill._id === activeSkillId}
          isExpanded={skill._id === expandedSkillId}
          activeFile={skill._id === activeSkillId ? activeFile : null}
          onToggleExpand={(id) => setExpandedSkillId((prev) => (prev === id ? null : id))}
        />
      ))}
    </VirtualGrid>
  );
}
