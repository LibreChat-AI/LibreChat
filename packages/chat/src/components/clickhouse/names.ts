import type { ToolLabel } from '../../core/parts/toolLabels';
import type { ToolCallLocalize } from '../../react/host';
import { isClickHouseServer } from './info';

type Keys = Record<keyof ToolLabel, string>;

const select: Keys = {
  name: 'com_ui_tool_name_select_query',
  running: 'com_ui_tool_running_select_query',
  completed: 'com_ui_tool_ran_select_query',
};
const query: Keys = {
  name: 'com_ui_tool_name_query',
  running: 'com_ui_tool_running_query',
  completed: 'com_ui_tool_ran_query',
};

const keys = new Map<string, Keys>([
  ['run_select_query', select],
  ['run_postgres_select_query', select],
  ['run_chdb_select_query', select],
  ['query', query],
  ['run_query', query],
  [
    'list_databases',
    {
      name: 'com_ui_tool_name_databases',
      running: 'com_ui_tool_listing_databases',
      completed: 'com_ui_tool_listed_databases',
    },
  ],
  [
    'list_tables',
    {
      name: 'com_ui_tool_name_tables',
      running: 'com_ui_tool_listing_tables',
      completed: 'com_ui_tool_listed_tables',
    },
  ],
  [
    'get_table_schema',
    {
      name: 'com_ui_tool_name_table_schema',
      running: 'com_ui_tool_reading_table_schema',
      completed: 'com_ui_tool_read_table_schema',
    },
  ],
]);

/** Words for the tools of a ClickHouse server, to pass as `toolLabel` of a host's tool calls. Tools
 *  it does not know, and those of other servers, keep their names. */
export function clickHouseToolLabel(
  toolName: string,
  serverName: string,
  localize: ToolCallLocalize,
): ToolLabel | undefined {
  const words = isClickHouseServer(serverName) ? keys.get(toolName) : undefined;
  return (
    words && {
      name: localize(words.name),
      running: localize(words.running),
      completed: localize(words.completed),
    }
  );
}
