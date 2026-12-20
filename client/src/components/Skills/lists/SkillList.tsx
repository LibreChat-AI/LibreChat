import { useState } from 'react';
import { ChevronRight, Pin } from 'lucide-react';
import { useSearchParams } from 'react-router-dom';
import { EmptyState, SectionIcons } from '@librechat/client';
import type { TSkillSummary } from 'librechat-data-provider';
import { useWorkspace } from '~/components/Workspace/presentation';
import { Collapse, NoMatches, VirtualGrid } from '~/components/ui';
import { TileGrid, Tile } from '~/components/Workspace/Tile';
import { skillHref } from '~/components/Skills/utils/links';
import SkillListItem from './SkillListItem';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

interface SkillListProps {
  skills: TSkillSummary[];
  activeSkillId?: string;
  sectionOpen: boolean;
  onSectionOpenChange: (open: boolean) => void;
  isFiltered?: boolean;
  onClearFilter?: () => void;
}

/** Collapsible skill list. Active/inactive toggling lives in the detail view. */
export default function SkillList({
  skills,
  activeSkillId,
  sectionOpen,
  onSectionOpenChange,
  isFiltered = false,
  onClearFilter,
}: SkillListProps) {
  const localize = useLocalize();
  const workspace = useWorkspace();
  const [searchParams] = useSearchParams();
  const activeFile = searchParams.get('file');
  const [expandedSkillId, setExpandedSkillId] = useState<string | null>(activeSkillId ?? null);

  if (skills.length === 0 && isFiltered) {
    return (
      <NoMatches
        icon={SectionIcons.skills}
        message={localize('com_ui_no_skills_match')}
        onClear={onClearFilter}
      />
    );
  }

  /* A page has no collapsible "My skills" group to put the message in. */
  if (workspace && skills.length === 0) {
    return (
      <EmptyState
        icon={SectionIcons.skills}
        title={localize('com_ui_skills_empty')}
        description={localize('com_ui_skills_empty_hint')}
      />
    );
  }

  if (workspace && skills.length > 0) {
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
    <div className="flex flex-col gap-px">
      {/* Section header */}
      <div className="flex items-center justify-between px-2 pb-2">
        <button
          type="button"
          onClick={() => onSectionOpenChange(!sectionOpen)}
          className="flex cursor-pointer items-center gap-1.5"
          aria-expanded={sectionOpen}
        >
          <ChevronRight
            className={cn(
              'text-text-secondary size-3 shrink-0 transition-transform duration-200',
              sectionOpen ? 'rotate-90' : 'rtl:rotate-180',
            )}
            aria-hidden="true"
          />
          <span className="text-text-secondary text-xs">{localize('com_ui_my_skills')}</span>
        </button>
      </div>

      {/* Skill items */}
      <Collapse open={sectionOpen}>
        <div className="flex flex-col gap-px">
          {skills.length === 0 ? (
            <EmptyState
              icon={SectionIcons.skills}
              title={localize('com_ui_skills_empty')}
              description={localize('com_ui_skills_empty_hint')}
            />
          ) : (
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
          )}
        </div>
      </Collapse>
    </div>
  );
}
