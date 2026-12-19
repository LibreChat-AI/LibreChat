import { ComponentTypes, SettingTypes } from 'librechat-data-provider';
import type { SettingDefinition, TConversation, TPreset } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';

export interface ParameterSection {
  id: string;
  label: TranslationKeys;
  settings: SettingDefinition[];
}

/**
 * The panel's order of questions, rather than the order the definitions happen to
 * arrive in.
 *
 * A provider hands over a flat list built for its API, so a panel that renders it
 * as-is asks about temperature, then reasoning, then whether to resend files, with
 * nothing to say which of those belong together. Grouping is the client's job
 * because it is a reading order, not part of the contract: the same key means the
 * same thing wherever it appears, so one map serves every endpoint.
 *
 * Keys are listed per section rather than matched by prefix. A provider is free to
 * name a parameter anything, and a wrong guess would file it under a heading that
 * misdescribes it; an unknown key falls to the last section instead, where it is
 * still visible and still editable.
 */
const SECTIONS: ReadonlyArray<{ id: string; label: TranslationKeys; keys: readonly string[] }> = [
  {
    id: 'identity',
    label: 'com_ui_params_identity',
    keys: ['chatGptLabel', 'modelLabel', 'promptPrefix', 'system'],
  },
  {
    id: 'sampling',
    label: 'com_ui_params_sampling',
    keys: ['temperature', 'topP', 'top_p', 'topK', 'frequency_penalty', 'presence_penalty'],
  },
  {
    id: 'limits',
    label: 'com_ui_params_limits',
    keys: [
      'maxContextTokens',
      'max_tokens',
      'maxOutputTokens',
      'maxTokens',
      'fileTokenLimit',
      'stop',
    ],
  },
  {
    id: 'reasoning',
    label: 'com_ui_params_reasoning',
    keys: [
      'effort',
      'reasoning_effort',
      'reasoning_mode',
      'reasoning_summary',
      'reasoning_context',
      'thinking',
      'thinkingBudget',
      'thinkingDisplay',
      'thinkingLevel',
      'verbosity',
    ],
  },
  {
    id: 'context',
    label: 'com_ui_context',
    keys: [
      'resendFiles',
      'imageDetail',
      'promptCache',
      'promptCacheTtl',
      'web_search',
      'url_context',
      'code_execution',
    ],
  },
  {
    id: 'advanced',
    label: 'com_ui_advanced',
    keys: ['useResponsesApi', 'disableStreaming', 'region', 'model'],
  },
  /** Everything a deployment added that this map has never heard of. */
  { id: 'other', label: 'com_ui_misc', keys: [] },
];

const SECTION_BY_KEY = new Map<string, string>(
  SECTIONS.flatMap((section) => section.keys.map((key) => [key, section.id] as const)),
);

/**
 * Whether a parameter needs the whole row rather than one of the two columns.
 *
 * Free text is the only thing in the panel that is read back as text: a system
 * prompt, a custom name, a list of stop sequences. Half of a 300px panel turns
 * those into a peephole. A number, a toggle or a choice says the same thing in a
 * narrow column as in a wide one, so two of them cost one row instead of two,
 * which is the whole reason the panel fits without hiding anything.
 */
/** The maximum choices a dropdown shows as one row of segments instead of a menu. */
const SEGMENTED_MAX_OPTIONS = 3;

/**
 * A dropdown with a few named choices renders as a segmented row: every option visible,
 * one click away. It takes the definition's `enumMappings` as the readable names, so a
 * dropdown without them keeps its menu.
 */
export function isSegmentedChoice(
  setting: Pick<SettingDefinition, 'component' | 'options' | 'enumMappings'>,
): boolean {
  return (
    setting.component === ComponentTypes.Dropdown &&
    setting.enumMappings != null &&
    (setting.options?.length ?? 0) > 0 &&
    (setting.options?.length ?? 0) <= SEGMENTED_MAX_OPTIONS
  );
}

export function isWideParameter(setting: SettingDefinition): boolean {
  if (setting.component === ComponentTypes.Textarea || setting.component === ComponentTypes.Tags) {
    return true;
  }
  /* Segments do not shrink below their labels, so they need the whole row of a column. */
  if (isSegmentedChoice(setting)) {
    return true;
  }
  return setting.component === ComponentTypes.Input && setting.type !== SettingTypes.Number;
}

/**
 * Files the parameters under their headings, keeping each provider's own order
 * inside a section and dropping the sections this endpoint has nothing for.
 *
 * Within a section the narrow parameters come first. They sit two to a row, so a
 * full-width one landing between them breaks the pairs on either side and leaves a
 * gap beside whatever follows it. Sending the wide ones to the end of their own
 * section packs the columns and leaves a single ragged edge at the bottom.
 */
export function groupParameters(parameters: SettingDefinition[]): ParameterSection[] {
  const bySection = new Map<string, SettingDefinition[]>();
  for (const setting of parameters) {
    if (setting == null) {
      continue;
    }
    const id = SECTION_BY_KEY.get(setting.key) ?? 'other';
    const existing = bySection.get(id);
    if (existing) {
      existing.push(setting);
      continue;
    }
    bySection.set(id, [setting]);
  }

  const sections: ParameterSection[] = [];
  for (const section of SECTIONS) {
    const settings = bySection.get(section.id);
    if (settings != null && settings.length > 0) {
      sections.push({
        id: section.id,
        label: section.label,
        settings: [
          ...settings.filter((setting) => !isWideParameter(setting)),
          ...settings.filter(isWideParameter),
        ],
      });
    }
  }
  return sections;
}

/** One slot in a packed row. A field takes a slot to itself; switches are a line each,
 *  so two of them share one. */
export interface ParameterCell {
  id: string;
  settings: SettingDefinition[];
  kind: 'field' | 'switches';
  /** How many columns the slot takes: free text needs two where the row has them. */
  units: number;
}

/** The part of a section that sits on one row. A section too long for a row continues
 *  on the next, and only its first part carries the heading. */
export interface ParameterSegment {
  section: ParameterSection;
  cells: ParameterCell[];
  lead: boolean;
  units: number;
}

export interface ParameterRow {
  segments: ParameterSegment[];
  /** Columns in use, which is what the row divides its width by. */
  units: number;
}

const SWITCHES_PER_CELL = 2;

/** A section as slots: its fields in the provider's order, then its switches in pairs.
 *  Switches go last for the same reason wide fields do in a panel, so the short ones
 *  run together instead of each leaving a tall slot mostly empty. */
function toCells(section: ParameterSection, capacity: number): ParameterCell[] {
  const cells: ParameterCell[] = [];
  const switches: SettingDefinition[] = [];
  for (const setting of section.settings) {
    if (setting.component === ComponentTypes.Switch) {
      switches.push(setting);
      continue;
    }
    cells.push({
      id: setting.key,
      settings: [setting],
      kind: 'field',
      units:
        isWideParameter(setting) && setting.component !== ComponentTypes.Tags
          ? Math.min(2, capacity)
          : 1,
    });
  }
  for (let index = 0; index < switches.length; index += SWITCHES_PER_CELL) {
    const settings = switches.slice(index, index + SWITCHES_PER_CELL);
    cells.push({ id: settings[0].key, settings, kind: 'switches', units: 1 });
  }
  return cells;
}

/**
 * Lays the sections out in rows of `capacity` columns with nothing left empty between
 * them, for a surface wide enough that one section per row would waste most of it.
 *
 * A section that fits beside the one before it shares that row. One that does not
 * starts a row of its own, and one longer than a row fills rows and leaves its
 * remainder open for the sections that follow. The order of sections and of the
 * parameters inside them never changes, so the rows read in the order they are tabbed.
 * A row that ends up short divides its width by what it holds rather than by
 * `capacity`; see `cellSpan`.
 */
export function packParameters(sections: ParameterSection[], capacity: number): ParameterRow[] {
  const rows: ParameterRow[] = [];
  let segments: ParameterSegment[] = [];
  let used = 0;
  const flush = () => {
    if (segments.length > 0) {
      rows.push({ segments, units: used });
    }
    segments = [];
    used = 0;
  };

  for (const section of sections) {
    let cells = toCells(section, capacity);
    let lead = true;
    while (cells.length > 0) {
      const total = cells.reduce((sum, cell) => sum + cell.units, 0);
      if (used > 0 && total > capacity - used) {
        flush();
        continue;
      }
      const taken: ParameterCell[] = [];
      let units = 0;
      for (const cell of cells) {
        if (units + cell.units > capacity - used) {
          break;
        }
        taken.push(cell);
        units += cell.units;
      }
      segments.push({ section, cells: taken, lead, units });
      lead = false;
      used += units;
      cells = cells.slice(taken.length);
      if (used >= capacity) {
        flush();
      }
    }
  }
  flush();
  return rows;
}

/** Tracks in the grid every packed row is drawn on; divisible by 1, 2, 3 and 4. */
export const PACKED_TRACKS = 12;

/**
 * How many of the row's tracks one column takes. A full row of four gets quarters and
 * a row of three gets thirds, so neither leaves a gap at its end. Where rows hold two
 * or one, a lone column takes the row. Where they hold four it stops at half: a single
 * slider stretched across a dialog is harder to use than the space beside it is to
 * look at.
 */
export function cellSpan(units: number, capacity: number): number {
  return PACKED_TRACKS / Math.max(units, capacity >= 4 ? 2 : 1);
}

/**
 * Whether a parameter's control has anything to show. A combobox or dropdown with no
 * choices renders nothing, which Bedrock's region does when the deployment lists no
 * regions; dropping it before grouping keeps a section from standing empty around it.
 */
export function hasControl(setting: SettingDefinition): boolean {
  if (
    setting.component !== ComponentTypes.Combobox &&
    setting.component !== ComponentTypes.Dropdown
  ) {
    return true;
  }
  return (setting.items?.length ?? 0) > 0 || (setting.options?.length ?? 0) > 0;
}

/**
 * Whether this conversation says something about a parameter that its default does
 * not already say. It is what the panel counts to tell the owner where their changes
 * are, so an absent value and a value equal to the default both read as untouched.
 */
export function isModified(
  setting: SettingDefinition,
  conversation: Partial<TConversation> | Partial<TPreset> | null,
): boolean {
  const value = conversation?.[setting.key as keyof typeof conversation];
  if (value == null) {
    return false;
  }
  const fallback = setting.default;
  /** Clearing a field reads as untouched only when there was nothing to clear. */
  if (value === '') {
    return fallback != null && fallback !== '';
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return Array.isArray(fallback) && fallback.length > 0;
    }
    return JSON.stringify(value) !== JSON.stringify(fallback);
  }
  return value !== fallback;
}

export function countModified(
  settings: SettingDefinition[],
  conversation: Partial<TConversation> | Partial<TPreset> | null,
): number {
  return settings.reduce(
    (count, setting) => (isModified(setting, conversation) ? count + 1 : count),
    0,
  );
}
