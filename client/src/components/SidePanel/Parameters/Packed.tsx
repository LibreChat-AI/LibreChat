import { useMediaQuery } from '@librechat/client';
import { ComponentTypes } from 'librechat-data-provider';
import type { TSetOption, TConversation, TPreset } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { ParameterCell, ParameterSection, ParameterSegment } from './groups';
import { cellSpan, countModified, packParameters } from './groups';
import { componentMapping } from './components';
import DynamicSwitch from './DynamicSwitch';
import DynamicTags from './DynamicTags';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

/** Static names for every width a segment can take on the twelve tracks of a row. */
const SPAN: Record<number, string> = {
  3: 'col-span-3',
  4: 'col-span-4',
  6: 'col-span-6',
  8: 'col-span-8',
  9: 'col-span-9',
  12: 'col-span-12',
};

const COLUMNS: Record<number, string> = {
  1: 'grid-cols-1',
  2: 'grid-cols-2',
  3: 'grid-cols-3',
  4: 'grid-cols-4',
};

type Values = Partial<TConversation> | Partial<TPreset> | null;

function Cell({
  cell,
  setOption,
  conversation,
}: {
  cell: ParameterCell;
  setOption: TSetOption;
  conversation: Values;
}) {
  if (cell.kind === 'switches') {
    /** Two lines of label and switch are as tall as one field, so a pair fills the
     *  slot; a lone one sits on the line the fields beside it keep their controls on. */
    return (
      <div
        className={cn(
          'flex h-full flex-col gap-2',
          cell.settings.length > 1 ? 'justify-between' : 'justify-end',
        )}
      >
        {cell.settings.map(({ key, default: defaultValue, ...rest }) => (
          <DynamicSwitch
            key={key}
            inline
            settingKey={key}
            defaultValue={defaultValue}
            {...rest}
            setOption={setOption}
            conversation={conversation}
          />
        ))}
      </div>
    );
  }
  const [{ key, default: defaultValue, ...rest }] = cell.settings;
  /** The slot stretches its control to the row, so fields whose labels wrap
   *  differently still line their inputs up. */
  const className = cn('*:h-full', cell.units > 1 && 'col-span-2');
  if (rest.component === ComponentTypes.Tags) {
    return (
      <div className={className}>
        <DynamicTags
          compact
          settingKey={key}
          defaultValue={defaultValue}
          {...rest}
          setOption={setOption}
          conversation={conversation}
        />
      </div>
    );
  }
  const Component = componentMapping[rest.component];
  if (!Component) {
    return null;
  }
  return (
    <div className={className}>
      <Component
        settingKey={key}
        defaultValue={defaultValue}
        {...rest}
        setOption={setOption}
        conversation={conversation}
      />
    </div>
  );
}

function Segment({
  segment,
  span,
  setOption,
  conversation,
}: {
  segment: ParameterSegment;
  /** Tracks one column takes on this row. */
  span: number;
  setOption: TSetOption;
  conversation: Values;
}) {
  const localize = useLocalize();
  const changed = segment.lead ? countModified(segment.section.settings, conversation) : 0;
  return (
    <div
      role="group"
      aria-label={localize(segment.section.label)}
      className={cn('flex min-w-0 flex-col', SPAN[segment.units * span])}
    >
      {segment.lead && changed > 0 && (
        <span className="sr-only">
          {localize(
            changed === 1 ? 'com_ui_params_changed_count_one' : 'com_ui_params_changed_count',
            { count: changed },
          )}
        </span>
      )}
      <div className={cn('grid flex-1 gap-x-4', COLUMNS[segment.units])}>
        {segment.cells.map((cell) => (
          <Cell key={cell.id} cell={cell} setOption={setOption} conversation={conversation} />
        ))}
      </div>
    </div>
  );
}

/**
 * The parameters for a surface with room to spare: a dialog over a full page, where
 * one section to a row leaves most of each row empty. Sections share rows, switches
 * take a line instead of a slot, and a short row spreads over the width it has. The
 * panel layout in `Sections` stays the one for a column.
 */
export default function Packed({
  single = false,
  sections,
  setOption,
  conversation,
  webSearchNotice,
}: {
  single?: boolean;
  sections: ParameterSection[];
  setOption: TSetOption;
  conversation: Values;
  webSearchNotice?: ReactNode;
}) {
  const wide = useMediaQuery('(min-width: 1024px)');
  const medium = useMediaQuery('(min-width: 640px)');
  let capacity = 1;
  if (!single && wide) {
    capacity = 4;
  } else if (!single && medium) {
    capacity = 2;
  }
  const rows = packParameters(sections, capacity);

  return (
    <div
      className={cn('flex flex-col', single ? 'gap-3' : 'gap-5')}
      data-testid="parameters-packed"
      data-columns={capacity}
    >
      {rows.map((row) => {
        const span = cellSpan(row.units, capacity);
        const showWebSearchNotice =
          webSearchNotice != null &&
          row.segments.some((segment) =>
            segment.cells.some((cell) =>
              cell.settings.some((setting) => setting.key === 'web_search'),
            ),
          );
        return (
          <div key={row.segments[0].cells[0].id} className="grid grid-cols-12 gap-x-4">
            {row.segments.map((segment) => (
              <Segment
                key={`${segment.section.id}-${segment.cells[0].id}`}
                segment={segment}
                span={span}
                setOption={setOption}
                conversation={conversation}
              />
            ))}
            {showWebSearchNotice && <div className="col-span-12 mt-3">{webSearchNotice}</div>}
          </div>
        );
      })}
    </div>
  );
}
