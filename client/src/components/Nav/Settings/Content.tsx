import { useLayoutEffect, useMemo, useRef } from 'react';
import { Search } from 'lucide-react';
import type { SettingsContextValue, SettingsTab, SettingEntry, SectionId } from './types';
import { filterSettings } from './search';
import { useLocalize } from '~/hooks';
import { registry } from './registry';
import Section from './Section';
import { TABS } from './types';

interface ContentProps {
  activeTab: SettingsTab;
  query: string;
  ctx: SettingsContextValue;
  initialSection?: SectionId;
  scrollKey?: number;
}

/** A slot holding rows lets each row pad itself; a slot holding any other block pads it. */
const SLOT = 'empty:hidden not-has-[[data-row]]:px-2 not-has-[[data-row]]:py-1.5';

function visible(entry: SettingEntry, ctx: SettingsContextValue): boolean {
  return !entry.show || entry.show(ctx);
}

export default function Content({
  activeTab,
  query,
  ctx,
  initialSection,
  scrollKey = 0,
}: ContentProps) {
  const localize = useLocalize();
  const tab = TABS.find((t) => t.id === activeTab)!;
  const targetRef = useRef<HTMLElement>(null);
  const scrolledKeyRef = useRef<number | null>(null);

  useLayoutEffect(() => {
    if (scrolledKeyRef.current !== scrollKey && targetRef.current != null) {
      targetRef.current.scrollIntoView({ block: 'start' });
      scrolledKeyRef.current = scrollKey;
    }
  }, [activeTab, initialSection, query, ctx, scrollKey]);

  const results = useMemo(
    () => (query.trim() ? filterSettings(registry, query, ctx, localize) : null),
    [query, ctx, localize],
  );

  if (results !== null) {
    return (
      <div aria-label={localize('com_ui_settings_results_aria')} aria-live="polite">
        {results.length === 0 ? (
          <div className="text-text-primary flex flex-col items-center gap-2 px-2 pt-12 text-center text-sm">
            <Search className="text-text-secondary h-5 w-5" aria-hidden="true" />
            <p className="break-words">
              {localize('com_ui_settings_no_results', { 0: query.trim() })}
            </p>
          </div>
        ) : (
          <div className="text-text-primary text-sm">
            {results.map(({ entry, label }) => {
              const Cmp = entry.Component;
              const tabMeta = TABS.find((t) => t.id === entry.tab)!;
              const sectionMeta = tabMeta.sections.find((s) => s.id === entry.section);
              return (
                <div key={entry.id} className="mb-4">
                  <div className="text-text-tertiary mb-1 text-xs">
                    {localize(tabMeta.labelKey)} ›{' '}
                    {sectionMeta ? localize(sectionMeta.labelKey) : label}
                  </div>
                  <div className={SLOT}>
                    <Cmp />
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  return (
    <div>
      {tab.sections.map((section) => {
        const entries = registry.filter(
          (e) => e.tab === activeTab && e.section === section.id && visible(e, ctx),
        );
        if (entries.length === 0) {
          return null;
        }
        return (
          <Section
            key={section.id}
            sectionRef={section.id === initialSection ? targetRef : undefined}
            heading={localize(section.labelKey)}
            icon={section.icon}
            bare={section.bare}
          >
            {entries.map((e) => {
              const Cmp = e.Component;
              return (
                <div key={e.id} data-settings-row className={SLOT}>
                  <Cmp />
                </div>
              );
            })}
          </Section>
        );
      })}
    </div>
  );
}
