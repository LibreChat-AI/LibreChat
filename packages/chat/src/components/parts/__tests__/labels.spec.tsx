/**
 * @jest-environment jsdom
 */
import { useMemo } from 'react';
import { useLocalize } from '@librechat/client';
import { render, screen } from '@testing-library/react';
import { ContentTypes, ToolCallTypes } from 'librechat-data-provider';
import type { TMessageContentParts } from 'librechat-data-provider';
import type { ToolCallChrome } from '../../../react/host';
import { createMessagePartsHost } from '../../../__fixtures__/partsHost';
import { MessagePartsHostProvider } from '../../../react/host';
import { clickHouseToolLabel } from '../../clickhouse/names';
import { initEnglish } from '../../../__fixtures__/i18n';
import ActivityPhaseGroup from '../ActivityPhaseGroup';
import ToolCallGroup from '../ToolCallGroup';
import ToolCall from '../ToolCall';

beforeAll(initEnglish);

const base = createMessagePartsHost();
const hostWith = (toolLabel?: ToolCallChrome['toolLabel']) =>
  createMessagePartsHost({
    useToolCallChrome: () => {
      const localize = useLocalize();
      const chrome = base.useToolCallChrome();
      return useMemo(() => ({ ...chrome, localize, toolLabel }), [chrome, localize]);
    },
  });
const labeled = hostWith(clickHouseToolLabel);
const plain = hostWith();

type Call = { name: string; output?: string; args?: string; failed?: boolean };
/** Arguments that are still being written. */
const partial = { args: '{"database":"sa' };
const select = { name: 'run_select_query_mcp_clickhouse' };
const tables = { name: 'list_tables_mcp_clickhouse' };
const done = { output: 'rows' };

const part = ({ name, output, args = '{}', failed }: Call, index = 0) =>
  ({
    type: ContentTypes.TOOL_CALL,
    [ContentTypes.TOOL_CALL]: {
      id: `call-${index}`,
      type: ToolCallTypes.TOOL_CALL,
      name,
      args,
      output,
      progress: output == null ? 0.5 : 1,
      ...(failed && { runStepStatus: 'failed' as const }),
    },
  }) satisfies TMessageContentParts;

const row = ({ name, output, args = '{}', failed }: Call) => (
  <ToolCall
    name={name}
    args={args}
    output={output}
    initialProgress={output == null ? 0.5 : 1}
    isSubmitting={output == null}
    runStepStatus={failed ? 'failed' : undefined}
    isLast
  />
);

const group = (...calls: Call[]) => (
  <ToolCallGroup
    parts={calls.map((call, idx) => ({ part: part(call, idx), idx }))}
    isSubmitting={calls.some(({ output }) => output == null)}
    isLast
    showThinking={false}
    renderPart={() => null}
    lastContentIdx={calls.length - 1}
  />
);

const line = (...calls: Call[]) => (
  <ActivityPhaseGroup
    labelPart={{
      type: ContentTypes.ACTIVITY_LABEL,
      activity_label: '',
      activity_label_type: 'phase',
      activity_start_index: 0,
      pending: true,
    }}
    hasContent
    liveParts={calls.map(part)}
  >
    {null}
  </ActivityPhaseGroup>
);

const draw = (node: React.ReactNode, host = labeled) =>
  render(<MessagePartsHostProvider host={host}>{node}</MessagePartsHostProvider>).container;

describe('the words a host has for a tool', () => {
  it.each([
    ['running', select, 'Running SELECT query'],
    ['completed', { ...select, ...done }, 'Ran SELECT query'],
    ['preparing', { ...tables, ...partial }, 'Preparing table list'],
    ['failed', { ...tables, output: 'Error: no access', failed: true }, 'Failed: table list'],
    ['with an intent', { ...select, ...done, args: '{"intent":"Count orders"}' }, 'Count orders'],
    ['of a tool without words', { name: 'ping_mcp_clickhouse', ...done }, 'Ran ping'],
    ['of another server', { name: 'list_tables_mcp_weather', ...done }, 'Ran list_tables'],
  ])('name a single row: %s', (_state, call, text) => {
    expect(draw(row(call))).toHaveTextContent(text);
  });

  it('are announced as they are shown', () => {
    draw(row(select));
    expect(document.querySelector('[aria-live="polite"]')).toHaveTextContent(
      /^Running SELECT query$/,
    );
  });

  it.each([
    ['one running call', [select], 'Running SELECT query'],
    ['one completed call', [{ ...select, ...done }], 'Ran SELECT query'],
    ['one call being prepared', [{ ...tables, ...partial }], 'Preparing table list'],
    ['one failed call', [{ ...tables, ...done, failed: true }], 'Failed: table list'],
    [
      'several calls',
      [
        { ...tables, ...done },
        { ...select, ...done },
      ],
      'table list, SELECT query',
    ],
  ])('name a group: %s', (_state, calls, text) => {
    expect(draw(group(...calls))).toHaveTextContent(text);
  });

  it.each([
    ['a running call', [select], 'Running SELECT query'],
    ['a completed call', [{ ...tables, ...done }], 'Listed tables'],
    ['a call being prepared', [{ ...tables, ...partial }], 'Preparing table list'],
    ['a failed call', [{ ...tables, ...done, failed: true }], 'Failed: table list'],
  ])('name the activity line: %s', (_state, calls, text) => {
    expect(draw(line(...calls))).toHaveTextContent(text);
  });

  it('leave every name as it is for a host that has none', () => {
    expect(draw(row({ ...select, ...done }), plain)).toHaveTextContent('Ran run_select_query');
    expect(draw(group({ ...select, ...done }), plain)).toHaveTextContent('Clickhouse');
    expect(draw(line(select), plain)).toHaveTextContent('Running clickhouse');
    expect(screen.queryByText(/SELECT query/)).toBeNull();
  });
});
