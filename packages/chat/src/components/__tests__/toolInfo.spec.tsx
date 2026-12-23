/**
 * @jest-environment jsdom
 */
import { render, screen } from '@testing-library/react';
import { ContentTypes, ToolCallTypes } from 'librechat-data-provider';
import type { TMessageContentParts } from 'librechat-data-provider';
import type { ToolInfo } from '../partTypes';
import { extendPartRenderers, partRenderers } from '../partRenderers';
import { Part } from '../Part';

/** The body renderer the package's tool card was last handed, and what finds one for it. */
let mockInfo: unknown;
let mockMatchInfo: unknown;
jest.mock('../parts/ToolCall', () => ({
  __esModule: true,
  default: ({ name, info, matchInfo }: { name: string; info?: unknown; matchInfo?: unknown }) => {
    mockInfo = info;
    mockMatchInfo = matchInfo;
    return <div data-testid="tool-call">{name}</div>;
  },
}));

const call = (name: string): TMessageContentParts =>
  ({
    type: ContentTypes.TOOL_CALL,
    [ContentTypes.TOOL_CALL]: {
      id: `call-${name}`,
      name,
      args: '{}',
      output: 'done',
      progress: 1,
      type: ToolCallTypes.TOOL_CALL,
    },
  }) as TMessageContentParts;

const draw = (name: string, renderers = partRenderers()) =>
  render(
    <Part
      part={call(name)}
      renderers={renderers}
      isSubmitting={false}
      showCursor={false}
      isCreatedByUser={false}
    />,
  );

const tabs: ToolInfo = () => <div>tabs</div>;

beforeEach(() => {
  mockInfo = 'unset';
});

describe('host bodies for the tool card', () => {
  it('hands the body to the package card for the named tool only', () => {
    const renderers = extendPartRenderers({ toolInfo: { run_select_query: tabs } });
    draw('run_select_query', renderers);
    expect(mockInfo).toBe(tabs);
    draw('list_tables', renderers);
    expect(mockInfo).toBeUndefined();
  });

  it('ignores names every object inherits', () => {
    draw('constructor', extendPartRenderers({ toolInfo: { run_select_query: tabs } }));
    expect(screen.getByTestId('tool-call')).toHaveTextContent('constructor');
    expect(mockInfo).toBeUndefined();
  });

  it('gives the package card no body when the host names none', () => {
    draw('run_select_query');
    expect(mockInfo).toBeUndefined();
    expect(partRenderers().toolInfo).toBeUndefined();
  });

  it('lets a whole-card entry for the same tool win', () => {
    draw(
      'run_select_query',
      extendPartRenderers({
        tools: { run_select_query: () => <div data-testid="host-card" /> },
        toolInfo: { run_select_query: tabs },
      }),
    );
    expect(screen.getByTestId('host-card')).toBeInTheDocument();
    expect(screen.queryByTestId('tool-call')).not.toBeInTheDocument();
  });

  it('hands the matcher to the package card, beside a body named for the tool', () => {
    const matchToolInfo = () => tabs;
    const renderers = extendPartRenderers({ toolInfo: { run_select_query: tabs }, matchToolInfo });
    draw('run_select_query', renderers);
    expect([mockInfo, mockMatchInfo]).toEqual([tabs, matchToolInfo]);
    draw('list_tables', renderers);
    expect([mockInfo, mockMatchInfo]).toEqual([undefined, matchToolInfo]);
  });

  it('keeps the matcher when renderers are extended again, and takes a new one', () => {
    const first = () => tabs;
    const second = () => undefined;
    const base = extendPartRenderers({ matchToolInfo: first });
    expect(extendPartRenderers({ toolInfo: {} }, base).matchToolInfo).toBe(first);
    expect(extendPartRenderers({ matchToolInfo: second }, base).matchToolInfo).toBe(second);
  });

  it('merges bodies entry by entry when renderers are extended twice', () => {
    const other: ToolInfo = () => null;
    const first = extendPartRenderers({ toolInfo: { run_select_query: tabs } });
    const second = extendPartRenderers({ toolInfo: { list_tables: other } }, first);
    expect(second.toolInfo).toEqual({ run_select_query: tabs, list_tables: other });
  });

  it('resolves toolInfo using the dispatched target tool name for call_tool invocations', () => {
    const dispatchedPart = {
      type: ContentTypes.TOOL_CALL,
      [ContentTypes.TOOL_CALL]: {
        id: 'call-dispatched',
        name: 'call_tool',
        args: '{"name":"run_select_query","arguments":"{}"}',
        output: 'done',
        progress: 1,
        type: ToolCallTypes.TOOL_CALL,
        dispatched: { name: 'run_select_query', args: '{}' },
      },
    } as TMessageContentParts;
    const renderers = extendPartRenderers({ toolInfo: { run_select_query: tabs } });
    render(
      <Part
        part={dispatchedPart}
        renderers={renderers}
        isSubmitting={false}
        showCursor={false}
        isCreatedByUser={false}
      />,
    );
    expect(screen.getByTestId('tool-call')).toHaveTextContent('run_select_query');
    expect(mockInfo).toBe(tabs);
  });
});
