import { useMemo, useState } from 'react';
import { useLocalize } from '@librechat/client';
import { ButtonGroup, Text, Separator } from '@clickhouse/click-ui';
import type { ReactElement, ReactNode } from 'react';
import type { EntityGroup, PeriodGroup } from './periods';
import type { CostEntry } from './types';
import { countDays, groupByEntity, groupByPeriod, parseLocalDate, sumCosts } from './periods';
import { usePanelChoice } from '../../react/parts/panel';
import { formatCredits } from './format';
import { Section } from './Section';
import { Fade } from './Fade';

const SHORT_DAY: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric' };
const LONG_DAY: Intl.DateTimeFormatOptions = { ...SHORT_DAY, year: 'numeric' };

/** A day as the reader writes it, or the text itself when it is no day. */
const formatDay = (text: string, options: Intl.DateTimeFormatOptions): string =>
  parseLocalDate(text)?.toLocaleDateString(undefined, options) ?? text;

function Breakdown({ entry }: { entry: CostEntry }): ReactElement | null {
  const metrics = Object.entries(entry.metrics).filter(([, value]) => value > 0);
  if (entry.totalCHC <= 0 || metrics.length === 0) {
    return null;
  }
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1">
      {metrics.map(([name, value]) => (
        <div key={name} className="flex items-baseline gap-1.5">
          <Text size="md" color="muted">
            {name.replace(/CHC$/, '')}
          </Text>
          <Text size="md">{formatCredits(value)}</Text>
        </div>
      ))}
    </div>
  );
}

function CostSection({
  name,
  label,
  total,
  children,
}: {
  /** Tells this section from the others of the result; labels can repeat. */
  name: string;
  label: string;
  total: number;
  children: ReactNode;
}): ReactElement {
  const [open, setOpen] = usePanelChoice(`cost:${name}`);
  return (
    <Section
      label={label}
      detail={formatCredits(total)}
      open={open}
      onToggle={() => setOpen(!open)}
    >
      <div className="w-full">{children}</div>
    </Section>
  );
}

function EntityCost({ entry }: { entry: CostEntry }): ReactElement {
  return (
    <div className="flex flex-col gap-1 px-3 py-1.5">
      <div className="flex items-center justify-between">
        <Text size="md" weight="medium">
          {entry.entityName}
        </Text>
        <Text size="md">{formatCredits(entry.totalCHC)}</Text>
      </div>
      <div className="flex items-center gap-2">
        <Text size="md" color="muted">
          {entry.entityType}
        </Text>
        <Breakdown entry={entry} />
      </div>
    </div>
  );
}

function DayCost({ entry, nested }: { entry: CostEntry; nested?: boolean }): ReactElement {
  return (
    <div
      className={nested ? 'flex flex-col gap-1 py-1 ps-6 pe-3' : 'flex flex-col gap-1 px-3 py-1.5'}
    >
      <div className="flex items-center justify-between">
        <Text size="md" color="muted">
          {formatDay(entry.date, nested ? SHORT_DAY : LONG_DAY)}
        </Text>
        <Text size="md">{formatCredits(entry.totalCHC)}</Text>
      </div>
      <Breakdown entry={entry} />
    </div>
  );
}

function PeriodSection({ group }: { group: PeriodGroup }): ReactElement {
  return (
    /** A week and its first day start on the same date, and only the label tells them apart. */
    <CostSection name={`${group.key}:${group.label}`} label={group.label} total={group.total}>
      {group.isLeaf ? (
        group.children.map((entry, i) => (
          <div key={`${entry.entityId}-${i}`}>
            <EntityCost entry={entry} />
            {i < group.children.length - 1 && <Separator size="md" />}
          </div>
        ))
      ) : (
        <div className="flex w-full flex-col gap-2 p-2">
          {group.children.map((child) => (
            <PeriodSection key={child.key} group={child} />
          ))}
        </div>
      )}
    </CostSection>
  );
}

function EntitySection({ group, weekly }: { group: EntityGroup; weekly: boolean }): ReactElement {
  const weeks = useMemo(
    () => (weekly ? groupByPeriod(group.entries, ['week']) : []),
    [group, weekly],
  );
  return (
    <CostSection name={group.id} label={group.name} total={group.total}>
      <div className="px-3 py-1.5">
        <span className="bg-surface-tertiary text-text-secondary rounded-full px-2.5 py-0.5 text-xs">
          {group.type}
        </span>
      </div>
      {weekly
        ? weeks.map((week, i) => (
            <div key={week.key}>
              <div className="flex items-center justify-between px-3 py-1.5">
                <Text size="md" weight="medium">
                  {week.label}
                </Text>
                <Text size="md">{formatCredits(week.total)}</Text>
              </div>
              {week.isLeaf &&
                week.children.map((entry, j) => (
                  <DayCost key={`${entry.date}-${j}`} entry={entry} nested />
                ))}
              {i < weeks.length - 1 && <Separator size="md" />}
            </div>
          ))
        : group.entries.map((entry, i) => (
            <div key={`${entry.date}-${i}`}>
              <DayCost entry={entry} />
              {i < group.entries.length - 1 && <Separator size="md" />}
            </div>
          ))}
    </CostSection>
  );
}

/** Costs by what caused them or by day, with weeks where they cover more than one. */
export function Costs({ costs }: { costs: CostEntry[] }): ReactElement {
  const localize = useLocalize();
  const [byDate, setByDate] = useState(false);
  const [grouped, setGrouped] = useState(true);
  const long = useMemo(() => countDays(costs) > 7, [costs]);
  const weekly = long && grouped;
  const entities = useMemo(() => groupByEntity(costs), [costs]);
  const periods = useMemo(
    () => (byDate ? groupByPeriod(costs, weekly ? ['week', 'day'] : ['day']) : []),
    [costs, byDate, weekly],
  );

  return (
    <div className="flex w-full flex-col gap-2">
      <div className="flex justify-end">
        <ButtonGroup
          options={[
            { value: 'entity', label: localize('com_ch_cost_by_entity') },
            { value: 'date', label: localize('com_ch_cost_by_date') },
          ]}
          selected={byDate ? 'date' : 'entity'}
          onClick={(value) => setByDate(value === 'date')}
        />
      </div>
      <div>
        <div className="mb-2 flex items-center justify-between">
          <Text size="md" weight="medium">
            {localize('com_ch_cost_total', { value: formatCredits(sumCosts(costs)) })}
          </Text>
          {long && (
            <ButtonGroup
              options={[
                { value: 'daily', label: localize('com_ch_cost_daily') },
                { value: 'weekly', label: localize('com_ch_cost_weekly') },
              ]}
              selected={weekly ? 'weekly' : 'daily'}
              onClick={(value) => setGrouped(value === 'weekly')}
            />
          )}
        </div>
        <div className="relative">
          <Fade edge="top" />
          <div className="flex max-h-[400px] flex-col gap-2 overflow-auto py-1.5">
            {byDate
              ? periods.map((group) => <PeriodSection key={group.key} group={group} />)
              : entities.map((group) => (
                  <EntitySection key={group.id} group={group} weekly={weekly} />
                ))}
          </div>
          <Fade edge="bottom" />
        </div>
      </div>
    </div>
  );
}
