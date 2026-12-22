import { render, screen, within } from '@testing-library/react';
import type { SettingDefinition } from 'librechat-data-provider';
import { groupParameters } from '../groups';
import Packed from '../Packed';

const mockColumns = jest.fn(() => 4);

jest.mock('@librechat/client', () => ({
  useMediaQuery: (query: string) => {
    const columns = mockColumns();
    return query.includes('1024') ? columns >= 4 : columns >= 2;
  },
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

jest.mock('../components', () => {
  const Stub = ({ settingKey }: { settingKey: string }) => (
    <div data-testid={`field-${settingKey}`} />
  );
  return { componentMapping: { slider: Stub, input: Stub, dropdown: Stub } };
});

jest.mock('../DynamicSwitch', () => ({
  __esModule: true,
  default: ({ settingKey, inline }: { settingKey: string; inline?: boolean }) => (
    <div data-testid={`switch-${settingKey}`} data-inline={String(inline === true)} />
  ),
}));

jest.mock('../DynamicTags', () => ({
  __esModule: true,
  default: ({ settingKey, compact }: { settingKey: string; compact?: boolean }) => (
    <div data-testid={`tags-${settingKey}`} data-compact={String(compact === true)} />
  ),
}));

const setting = (key: string, over: Partial<SettingDefinition> = {}): SettingDefinition =>
  ({ key, type: 'number', component: 'slider', ...over }) as SettingDefinition;
const toggle = (key: string) => setting(key, { type: 'boolean', component: 'switch' });

const sections = groupParameters([
  setting('temperature'),
  setting('top_p'),
  setting('frequency_penalty'),
  setting('presence_penalty'),
  setting('stop', { type: 'array', component: 'tags' }),
  setting('reasoning_effort'),
  setting('reasoning_summary'),
  setting('reasoning_mode'),
  setting('reasoning_context'),
  setting('verbosity'),
  toggle('resendFiles'),
  setting('imageDetail'),
  toggle('web_search'),
  toggle('useResponsesApi'),
  toggle('disableStreaming'),
]);

const renderPacked = () =>
  render(<Packed sections={sections} setOption={() => () => undefined} conversation={null} />);

describe('Packed', () => {
  beforeEach(() => {
    mockColumns.mockReturnValue(4);
  });

  it('draws no visible section headings and keeps each section in a named group', () => {
    renderPacked();

    expect(screen.queryAllByRole('heading')).toHaveLength(0);
    const [reasoning, overflow] = screen.getAllByRole('group', { name: 'com_ui_params_reasoning' });
    expect(within(reasoning).getByTestId('field-reasoning_context')).toBeInTheDocument();
    expect(within(overflow).getByTestId('field-verbosity')).toBeInTheDocument();
  });

  /** The overflow shares its row with the sections that follow, which is what closes
   *  the gap a fifth parameter would otherwise leave beside it. */
  it('seats short sections beside the end of a long one', () => {
    renderPacked();

    const row = screen.getByTestId('field-verbosity').closest('.grid-cols-12');
    expect(row).not.toBeNull();
    expect(within(row as HTMLElement).getByTestId('field-imageDetail')).toBeInTheDocument();
    expect(within(row as HTMLElement).getByTestId('switch-disableStreaming')).toBeInTheDocument();
  });

  it('draws every switch on one line and the tags field at field height', () => {
    renderPacked();

    for (const key of ['resendFiles', 'web_search', 'useResponsesApi', 'disableStreaming']) {
      expect(screen.getByTestId(`switch-${key}`)).toHaveAttribute('data-inline', 'true');
    }
    expect(screen.getByTestId('tags-stop')).toHaveAttribute('data-compact', 'true');
  });

  it('follows the order it was given, so tabbing follows reading', () => {
    renderPacked();

    const order = [...document.querySelectorAll('[data-testid]')]
      .map((node) => node.getAttribute('data-testid'))
      .filter((id) => id !== 'parameters-packed');
    expect(order.slice(-6)).toEqual([
      'field-verbosity',
      'field-imageDetail',
      'switch-resendFiles',
      'switch-web_search',
      'switch-useResponsesApi',
      'switch-disableStreaming',
    ]);
  });

  it.each([
    [4, '4'],
    [2, '2'],
    [1, '1'],
  ])('lays out %i columns at that width', (columns, expected) => {
    mockColumns.mockReturnValue(columns);
    renderPacked();

    expect(screen.getByTestId('parameters-packed')).toHaveAttribute('data-columns', expected);
    expect(screen.queryAllByRole('heading')).toHaveLength(0);
  });

  it('renders an optional web search notice beneath the row containing web_search', () => {
    render(
      <Packed
        sections={sections}
        setOption={() => () => undefined}
        conversation={null}
        webSearchNotice={<div role="status">{'Responses API notice'}</div>}
      />,
    );

    const row = screen.getByTestId('switch-web_search').closest('.grid-cols-12');
    expect(row).not.toBeNull();
    expect(within(row as HTMLElement).getByRole('status')).toHaveTextContent(
      'Responses API notice',
    );
  });
});
