import { useId, useState, useRef, useLayoutEffect, useContext, useMemo, createRef } from 'react';
import * as Ariakit from '@ariakit/react';
import { Check, ChevronDown } from 'lucide-react';
import { Button, DropdownPopup, ErrorCard, OGDialog, OGDialogTemplate } from '@librechat/client';
import type { VersionContext, VersionRecord, VersionWithId } from '../Version/types';
import type { LoadFailure } from '~/hooks/useLoadFailure';
import type { MenuItemProps } from '~/common/menus';
import type { TranslationKeys } from '~/hooks';
import { ClockContext } from '~/components/Workspace/presentation';
import { sameField } from '../Version/isActiveVersion';
import { retryAction } from '~/hooks/useLoadFailure';
import { useLocalize } from '~/hooks';

const fields: [TranslationKeys, string[]][] = [
  ['com_ui_name', ['name']],
  ['com_ui_avatar', ['avatar']],
  ['com_ui_description', ['description']],
  ['com_ui_category', ['category']],
  ['com_ui_model', ['provider', 'model', 'sdk_runtime']],
  ['com_ui_model_parameters', ['model_parameters', 'text_only']],
  ['com_ui_instructions', ['instructions', 'instructionsPrompt']],
  ['com_ui_conversation_starters', ['conversation_starters']],
  [
    'com_ui_tools_section_title',
    [
      'tools',
      'capabilities',
      'tool_options',
      'actions',
      'end_after_tools',
      'hide_sequential_outputs',
      'stateful_code_sessions',
    ],
  ],
  ['com_ui_agent_chain', ['agent_ids']],
  ['com_ui_skills', ['skills', 'skills_enabled', 'skills_scope', 'skill_authoring_enabled']],
  ['com_agents_file_context_label', ['tool_resources']],
  ['com_ui_support_contact', ['support_contact']],
  ['com_ui_agent_recursion_limit', ['recursion_limit']],
  ['com_ui_agent_callers', ['allow_parameter_overrides', 'allow_caller_instructions']],
  ['com_ui_agent_visuals', ['visuals']],
  ['com_ui_agent_custom_visuals', ['custom_visuals']],
];

function changes(
  version: VersionRecord,
  previous: VersionRecord | undefined,
  localize: ReturnType<typeof useLocalize>,
) {
  if (!previous) {
    return [localize('com_ui_created')];
  }
  const labels = fields
    .filter(([, keys]) => keys.some((key) => !sameField(key, version, previous)))
    .map(([label]) =>
      label === 'com_ui_name' && version.name
        ? localize('com_agents_changed_name', { name: version.name })
        : localize(label).toLocaleLowerCase(),
    );
  if (!labels.length) {
    labels.push(localize('com_agents_other_settings'));
  }
  const choices = labels.map((_, index) => {
    const count = labels.length - index - 1;
    const names = labels.slice(0, index + 1).join(', ');
    return count
      ? localize('com_agents_changed_more', { fields: names, count })
      : localize('com_agents_changed', { fields: names });
  });
  // A long new name must not push the count of other changes off the line.
  if (labels.length > 1 && version.name && version.name !== previous.name) {
    choices.unshift(
      localize('com_agents_changed_more', {
        fields: localize('com_ui_name').toLocaleLowerCase(),
        count: labels.length - 1,
      }),
    );
  }
  return choices;
}

/** Keep the complete list in the accessible name. The visible line fits as many fields as
 * the menu allows, including the translated suffix in the measured width. */
function Summary({ choices }: { choices: string[] }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [index, setIndex] = useState(choices.length - 1);
  useLayoutEffect(() => {
    const line = ref.current;
    if (!line || choices.length < 2) {
      return;
    }
    const fit = () => {
      const width = line.clientWidth;
      const last = Array.from(line.children).findLastIndex((item) => item.scrollWidth <= width);
      setIndex(Math.max(0, last));
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(line);
    return () => observer.disconnect();
  }, [choices]);

  return (
    <span ref={ref} className="text-text-secondary relative truncate text-xs" aria-hidden="true">
      {choices[index] ?? choices.at(-1)}
      {choices.length > 1 &&
        choices.map((text, i) => (
          <span key={i} className="invisible absolute inset-0 w-max">
            {text}
          </span>
        ))}
    </span>
  );
}

export default function Versions({
  context,
  count,
  pending,
  failure,
  restore,
}: {
  context: VersionContext;
  count: string | null;
  pending: boolean;
  failure: LoadFailure | null;
  restore: (index: number) => void;
}) {
  const localize = useLocalize();
  const { hour12 } = useContext(ClockContext);
  const id = useId();
  const [open, setOpen] = useState(false);
  const [chosenIndex, setChosen] = useState<number | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const { versionIds, versions } = context;
  const triggers = useMemo(
    () => Array.from({ length: versions.length }, () => createRef<HTMLButtonElement>()),
    [versions.length],
  );
  const chosen = versionIds.find((entry) => entry.originalIndex === chosenIndex);
  const live = versionIds.find((entry) => entry.isActive);
  const title = localize('com_ui_agent_version_history');
  const label = (entry: VersionWithId) =>
    localize('com_ui_agent_version_title', { versionNumber: entry.originalIndex + 1 });
  const when = ({ version }: VersionWithId) => {
    const date = new Date(version.updatedAt ?? version.createdAt);
    return Number.isNaN(date.getTime())
      ? localize('com_ui_agent_version_no_date')
      : date.toLocaleString(undefined, {
          month: 'short',
          day: 'numeric',
          year: date.getFullYear() === new Date().getFullYear() ? undefined : 'numeric',
          hour: 'numeric',
          minute: '2-digit',
          hour12,
        });
  };

  const saved = chosen && when(chosen);
  const snapshot = chosen?.version;
  const instructions =
    typeof snapshot?.instructions === 'string' ? snapshot.instructions.trim() : '';
  const rows = [
    {
      label: localize('com_agents_editor_saved'),
      value: saved !== localize('com_ui_agent_version_no_date') ? saved : null,
    },
    {
      label: localize('com_ui_model'),
      value: typeof snapshot?.model === 'string' ? snapshot.model.trim() : null,
    },
    {
      label: localize('com_ui_tools'),
      value: Array.isArray(snapshot?.tools) ? snapshot.tools.length : null,
    },
    {
      label: localize('com_ui_skills'),
      value: Array.isArray(snapshot?.skills) ? snapshot.skills.length : null,
    },
  ].filter(({ value }) => value != null && value !== '');

  const errorNotice = failure ? (
    <ErrorCard
      inline
      message={localize('com_ui_agent_version_error')}
      manualRetryFailed={failure.manualRetryFailed}
      action={retryAction(failure, localize('com_ui_retry'))}
    />
  ) : null;

  if (!versionIds.length) {
    if (errorNotice) {
      return errorNotice;
    }
    return (
      <p role="status" className="text-text-secondary text-sm">
        {localize(pending ? 'com_ui_loading' : 'com_ui_agent_version_empty')}
      </p>
    );
  }

  const items: MenuItemProps[] = !open
    ? []
    : versionIds.map((entry) => {
        const { version, isActive } = entry;
        const action = localize(
          isActive ? 'com_ui_agent_version_current' : 'com_ui_agent_version_restore',
        );
        const date = when(entry);
        const summary = changes(version, versions[entry.id + 1], localize);
        return {
          label: label(entry),
          ariaLabel: [action, label(entry), date, summary.at(-1)].join(', '),
          ariaChecked: isActive,
          ariaRole: 'menuitemradio',
          disabled: pending,
          hideOnClick: isActive,
          ref: triggers[entry.originalIndex],
          onClick: () => {
            if (!isActive) {
              setChosen(entry.originalIndex);
            }
          },
          render: (props) => (
            <button {...props} type="button">
              <span className="flex w-full min-w-0 items-center gap-2 text-start">
                <span className="flex min-w-0 flex-1 flex-col gap-1">
                  <span className="flex items-center justify-between gap-2">
                    <span className="shrink-0 font-medium">{label(entry)}</span>
                    <span className="text-text-secondary truncate text-xs">{date}</span>
                  </span>
                  <Summary choices={summary} />
                </span>
                <span className="size-4 shrink-0" aria-hidden="true">
                  {isActive && <Check className="size-4" />}
                </span>
              </span>
            </button>
          ),
        };
      });

  return (
    <section data-agent-field="" className="flex min-w-0 flex-col gap-2">
      <h3 id={id} className="text-sm font-medium">
        {localize('com_ui_agent_version')}
      </h3>
      <DropdownPopup
        portal
        sameWidth
        minWidth="14rem"
        /* Eight two-line versions plus the menu padding and borders. */
        className="me-0! max-h-[min(29rem+2px,var(--popover-available-height))]!"
        unmountOnHide
        focusLoop
        menuId={id + '-versions'}
        isOpen={open}
        setIsOpen={setOpen}
        items={items}
        trigger={
          <Ariakit.MenuButton
            ref={trigger}
            aria-label={[title, count, live && label(live)].filter(Boolean).join(', ')}
            render={
              <Button type="button" variant="outline-toggle" className="w-full justify-start" />
            }
          >
            <span className="shrink-0">{live ? label(live) : title}</span>
            <span className="text-text-secondary ms-auto truncate text-xs">
              {live && when(live)}
            </span>
            <ChevronDown className="size-4 shrink-0" aria-hidden="true" />
          </Ariakit.MenuButton>
        }
      />
      {errorNotice}
      <OGDialog
        open={chosen != null}
        triggerRef={chosen ? triggers[chosen.originalIndex] : trigger}
        onOpenChange={(next) => {
          if (!next) setChosen(null);
        }}
      >
        {chosen && (
          <OGDialogTemplate
            className="max-w-md"
            title={localize('com_ui_agent_version_restore_confirm')}
            main={
              <div className="space-y-2 text-sm">
                <p className="font-medium">{label(chosen)}</p>
                {(rows.length > 0 || instructions) && (
                  <dl className="bg-surface-secondary border-border-light space-y-2 rounded-lg border p-3 text-xs">
                    {rows.map((row) => (
                      <div key={row.label} className="flex items-start justify-between gap-3">
                        <dt className="text-text-secondary">{row.label}</dt>
                        <dd className="min-w-0 text-end font-medium wrap-anywhere">{row.value}</dd>
                      </div>
                    ))}
                    {instructions && (
                      <div className="border-border-light space-y-1 not-first:border-t not-first:pt-2">
                        <dt className="text-text-secondary">{localize('com_ui_instructions')}</dt>
                        <dd className="line-clamp-3 leading-relaxed wrap-anywhere whitespace-pre-wrap">
                          {instructions}
                        </dd>
                      </div>
                    )}
                  </dl>
                )}
                <p>{localize('com_ui_agent_version_restore_description')}</p>
              </div>
            }
            selection={{
              selectText: localize('com_ui_agent_version_restore'),
              selectHandler: () => {
                if (!pending && !chosen.isActive) {
                  setOpen(false);
                  setChosen(null);
                  restore(chosen.id);
                }
              },
            }}
          />
        )}
      </OGDialog>
    </section>
  );
}
