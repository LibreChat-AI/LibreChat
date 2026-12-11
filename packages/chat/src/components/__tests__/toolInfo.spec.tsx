/**
 * @jest-environment jsdom
 */
import { render, screen } from '@testing-library/react';
import { ContentTypes, ToolCallTypes } from 'librechat-data-provider';
import type { TMessageContentParts } from 'librechat-data-provider';
import type { ToolInfoRenderer } from '../partTypes';
import { extendPartRenderers, partRenderers } from '../partRenderers';
import { Part } from '../Part';

/** The body renderer the package's tool card was last handed. */
let mockRenderInfo: unknown;
jest.mock('../parts/ToolCall', () => ({
  __esModule: true,
  default: ({ name, renderInfo }: { name: string; renderInfo?: unknown }) => {
    mockRenderInfo = renderInfo;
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

const tabs: ToolInfoRenderer = () => <div>tabs</div>;

beforeEach(() => {
  mockRenderInfo = 'unset';
});

describe('host bodies for the tool card', () => {
  it('hands the body to the package card for the named tool only', () => {
    const renderers = extendPartRenderers({ toolInfo: { run_select_query: tabs } });
    draw('run_select_query', renderers);
    expect(mockRenderInfo).toBe(tabs);
    draw('list_tables', renderers);
    expect(mockRenderInfo).toBeUndefined();
  });

  it('ignores names every object inherits', () => {
    draw('constructor', extendPartRenderers({ toolInfo: { run_select_query: tabs } }));
    expect(screen.getByTestId('tool-call')).toHaveTextContent('constructor');
    expect(mockRenderInfo).toBeUndefined();
  });

  it('gives the package card no body when the host names none', () => {
    draw('run_select_query');
    expect(mockRenderInfo).toBeUndefined();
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

  it('merges bodies entry by entry when renderers are extended twice', () => {
    const other: ToolInfoRenderer = () => null;
    const first = extendPartRenderers({ toolInfo: { run_select_query: tabs } });
    const second = extendPartRenderers({ toolInfo: { list_tables: other } }, first);
    expect(second.toolInfo).toEqual({ run_select_query: tabs, list_tables: other });
  });
});
