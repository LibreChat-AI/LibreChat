import { useId } from 'react';
import { ComponentTypes } from 'librechat-data-provider';
import type { TSetOption, TConversation, TPreset } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { ParameterSection } from './groups';
import type { TranslationKeys } from '~/hooks';
import { countModified, isWideParameter } from './groups';
import { componentMapping } from './components';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

/** A section's name and how many of its parameters this conversation has set, which is
 *  what the owner scans for before reaching for Reset. Shared by every layout of the
 *  parameters so a section reads the same wherever it is drawn. */
export function SectionHeading({
  id,
  label,
  changed,
  className,
}: {
  id: string;
  label: TranslationKeys;
  changed: number;
  className?: string;
}) {
  const localize = useLocalize();
  return (
    <h3
      id={id}
      className={cn(
        'text-text-secondary flex items-center gap-1.5 text-xs font-semibold tracking-wide uppercase',
        className,
      )}
    >
      <span className="truncate">{localize(label)}</span>
      {changed > 0 && (
        <>
          <span
            aria-hidden="true"
            className="bg-surface-tertiary text-text-primary shrink-0 rounded-full px-1.5 text-xs font-normal tracking-normal normal-case tabular-nums"
          >
            {changed}
          </span>
          <span className="sr-only">
            {localize(
              changed === 1 ? 'com_ui_params_changed_count_one' : 'com_ui_params_changed_count',
              { count: changed },
            )}
          </span>
        </>
      )}
    </h3>
  );
}

/** One section: its heading and its parameters, two to a row. A surface wide enough to
 *  seat several sections side by side lays them out itself and takes them from here. */
export function Section({
  section,
  setOption,
  conversation,
  webSearchNotice,
  className,
}: {
  section: ParameterSection;
  setOption: TSetOption;
  conversation: Partial<TConversation> | Partial<TPreset> | null;
  webSearchNotice?: ReactNode;
  className?: string;
}) {
  const headingId = useId();
  const changed = countModified(section.settings, conversation);
  const showWebSearchNotice =
    webSearchNotice != null && section.settings.some((setting) => setting.key === 'web_search');

  return (
    <section aria-labelledby={headingId} className={className}>
      <SectionHeading id={headingId} label={section.label} changed={changed} className="mb-2" />
      <div className="grid grid-cols-2 gap-x-3 gap-y-2.5">
        {section.settings.map((setting) => {
          const Component = componentMapping[setting.component];
          if (!Component) {
            return null;
          }
          const { key, default: defaultValue, ...rest } = setting;

          /** The cell owns the span, not the control. The definitions carry a
           *  columnSpan written for the four-column preset dialog, which says
           *  nothing about a panel this narrow. */
          /** The cell stretches its control to the row, so a pair whose labels
           *  wrap differently still lines their inputs up. Applied here rather
           *  than in the shared controls, which the preset editors reuse. */
          return (
            <div
              key={key}
              className={cn(
                '*:h-full',
                isWideParameter(setting) || setting.component === ComponentTypes.Slider
                  ? 'col-span-2'
                  : 'col-span-1',
              )}
            >
              <Component
                settingKey={key}
                defaultValue={defaultValue}
                {...rest}
                setOption={setOption}
                conversation={conversation}
              />
            </div>
          );
        })}
      </div>
      {showWebSearchNotice && <div className="mt-2.5">{webSearchNotice}</div>}
    </section>
  );
}

/**
 * The grouped parameter grid shared by the chat panel and the agent builder, so a
 * parameter takes the same space and sits under the same heading in both.
 */
export default function Sections({
  sections,
  setOption,
  conversation,
  webSearchNotice,
}: {
  sections: ParameterSection[];
  setOption: TSetOption;
  conversation: Partial<TConversation> | Partial<TPreset> | null;
  webSearchNotice?: ReactNode;
}) {
  return (
    <>
      {/* Every parameter this model can act on is on screen. A disclosure would
          trade the one thing a settings panel is for, seeing the current state at a
          glance, for vertical space that pairing and quieter headings give back
          anyway. */}
      {sections.map((section) => (
        <Section
          key={section.id}
          section={section}
          setOption={setOption}
          conversation={conversation}
          webSearchNotice={webSearchNotice}
          className="pt-4 first:pt-0"
        />
      ))}
    </>
  );
}
