import { useForm, FormProvider } from 'react-hook-form';
import { render, screen, fireEvent } from '@testing-library/react';
import { AgentCapabilities, resolveSubagents } from 'librechat-data-provider';
import type { AgentSubagentsConfig, TAgentsEndpoint, TAgentsMap } from 'librechat-data-provider';
import type { UseFormReturn } from 'react-hook-form';
import type { AgentForm } from '~/common';
import Graphs from '../Graphs';

let mockAgentsConfig: Partial<TAgentsEndpoint>;
let mockAgentsMap: TAgentsMap = {};
let mockGetValues: UseFormReturn<AgentForm>['getValues'];
jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));
jest.mock('~/Providers', () => ({
  useAgentPanelContext: () => ({ agentsConfig: mockAgentsConfig }),
  useAgentsMapContext: () => mockAgentsMap,
}));
const team = {
  type: 'review',
  name: 'Review',
  description: 'Review work',
  agent_ids: ['parent'],
  edges: [],
  entry_agent_id: 'parent',
  result_agent_id: 'parent',
};
const initialSubagents: AgentSubagentsConfig = {
  enabled: false,
  graphsEnabled: true,
  allowSelf: false,
  agent_ids: ['child'],
  graphs: [team],
};
function Harness({ subagents = initialSubagents }: { subagents?: AgentSubagentsConfig }) {
  const methods = useForm<AgentForm>({
    defaultValues: {
      subagents,
      edges: [{ from: 'parent', to: 'handoff', edgeType: 'handoff' }],
    },
  });
  mockGetValues = methods.getValues;
  return (
    <FormProvider {...methods}>
      <Graphs currentAgentId="parent" />
    </FormProvider>
  );
}

test('a saved team is drawn by its connections, and the draft is redrawn as it is edited', () => {
  mockAgentsMap = {
    plan: { id: 'plan', name: 'Planner' },
    research: { id: 'research', name: 'Researcher' },
    write: { id: 'write', name: 'Writer' },
  } as unknown as TAgentsMap;
  const branched = {
    ...team,
    agent_ids: ['plan', 'research', 'parent', 'write'],
    edges: [
      { from: 'plan', to: ['research', 'parent'], edgeType: 'direct' as const },
      { from: ['research', 'parent'], to: 'write', edgeType: 'direct' as const },
    ],
    entry_agent_id: 'plan',
    result_agent_id: 'write',
  };
  render(<Harness subagents={{ ...initialSubagents, graphs: [branched] }} />);
  const lines = () =>
    screen.getByRole('img', { name: 'com_ui_agent_graphs_drawing' }).querySelectorAll('path');

  const drawing = screen.getByRole('img', { name: 'com_ui_agent_graphs_drawing' });
  for (const name of ['Planner', 'Researcher', 'com_ui_agent_graphs_self', 'Writer']) {
    expect(drawing).toHaveTextContent(name);
  }
  /** Two branches out of the planner and two into the writer: four lines, not a chain of three. */
  expect(lines()).toHaveLength(4);
  expect(drawing).toHaveAccessibleDescription(
    'Planner; com_ui_agent_graphs_then Researcher, com_ui_agent_graphs_self; com_ui_agent_graphs_then Writer',
  );

  fireEvent.click(screen.getByRole('button', { name: 'com_ui_agent_graphs_edit' }));
  expect(lines()).toHaveLength(4);
  fireEvent.click(screen.getAllByRole('button', { name: 'com_ui_agent_graphs_remove_edge' })[1]);
  expect(lines()).toHaveLength(2);
  mockAgentsMap = {};
});

test('disabling graph teams retains definitions and leaves ordinary subagents and handoffs alone', () => {
  render(<Harness />);
  fireEvent.click(screen.getByRole('switch', { name: 'com_ui_agent_graphs_enable' }));
  expect(mockGetValues('subagents')).toEqual({
    enabled: false,
    graphsEnabled: false,
    allowSelf: false,
    agent_ids: ['child'],
    graphs: [team],
  });
  expect(mockGetValues('edges')).toEqual([{ from: 'parent', to: 'handoff', edgeType: 'handoff' }]);
});

test('cancelled graph edits never change the saved form and invalid graphs cannot be applied', () => {
  render(<Harness />);
  fireEvent.click(screen.getByRole('button', { name: 'com_ui_agent_graphs_edit' }));
  fireEvent.change(screen.getByLabelText('com_ui_agent_graphs_name'), { target: { value: '' } });
  fireEvent.click(screen.getByRole('button', { name: 'com_ui_agent_graphs_save' }));
  expect(screen.getByRole('alert')).toBeVisible();
  expect(mockGetValues('subagents.graphs')).toEqual([team]);
  fireEvent.click(screen.getByRole('button', { name: 'com_ui_cancel' }));
  expect(mockGetValues('subagents.graphs')).toEqual([team]);
});

test.each([false, true])(
  'editing one saved team preserves graph enablement=%s and every other team',
  (graphsEnabled) => {
    const otherTeam = { ...team, type: 'other_review', name: 'Other Review' };
    const subagents = {
      ...initialSubagents,
      enabled: true,
      shareFiles: true,
      graphsEnabled,
      graphs: [team, otherTeam],
    };
    render(<Harness subagents={subagents} />);
    fireEvent.click(screen.getAllByRole('button', { name: 'com_ui_agent_graphs_edit' })[0]);
    fireEvent.change(screen.getByLabelText('com_ui_agent_graphs_name'), {
      target: { value: 'Renamed Review' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_agent_graphs_save' }));
    expect(mockGetValues('subagents')).toEqual({
      ...subagents,
      graphs: [{ ...team, name: 'Renamed Review' }, otherTeam],
    });
    expect(screen.getByRole('switch', { name: 'com_ui_agent_graphs_enable' })).toHaveAttribute(
      'aria-checked',
      String(graphsEnabled),
    );
    expect(mockGetValues('edges')).toEqual([
      { from: 'parent', to: 'handoff', edgeType: 'handoff' },
    ]);
  },
);

test('a disable choice made while editing is retained when the draft is applied', () => {
  render(<Harness />);
  fireEvent.click(screen.getByRole('button', { name: 'com_ui_agent_graphs_edit' }));
  fireEvent.change(screen.getByLabelText('com_ui_agent_graphs_description'), {
    target: { value: 'Updated review work' },
  });
  fireEvent.click(screen.getByRole('switch', { name: 'com_ui_agent_graphs_enable' }));
  fireEvent.click(screen.getByRole('button', { name: 'com_ui_agent_graphs_save' }));
  expect(mockGetValues('subagents')).toEqual({
    ...initialSubagents,
    graphsEnabled: false,
    graphs: [{ ...team, description: 'Updated review work' }],
  });
});

test('removing one disabled team does not activate any remaining definitions', () => {
  const otherTeam = { ...team, type: 'other_review', name: 'Other Review' };
  const subagents = { ...initialSubagents, graphsEnabled: false, graphs: [team, otherTeam] };
  render(<Harness subagents={subagents} />);
  fireEvent.click(screen.getAllByRole('button', { name: 'com_ui_agent_graphs_remove' })[0]);
  expect(mockGetValues('subagents')).toEqual({ ...subagents, graphs: [otherTeam] });
});

beforeEach(() => {
  mockAgentsMap = {};
  mockAgentsConfig = {
    maxSubagents: 2,
    capabilities: [AgentCapabilities.subagents, AgentCapabilities.subagent_graphs],
  };
});

test.each([
  { capabilities: [AgentCapabilities.subagent_graphs] },
  { capabilities: [AgentCapabilities.subagents] },
  { capabilities: [] },
])('legacy edits retain the stored capability choice: %j', ({ capabilities }) => {
  mockAgentsConfig.capabilities = capabilities;
  const subagents = { enabled: true, allowSelf: false, graphs: [team] };
  render(<Harness subagents={subagents} />);
  expect(screen.getByRole('switch')).toHaveAttribute(
    'aria-checked',
    String(capabilities.includes(AgentCapabilities.subagents)),
  );
  fireEvent.click(screen.getByRole('button', { name: 'com_ui_agent_graphs_edit' }));
  fireEvent.change(screen.getByLabelText('com_ui_agent_graphs_name'), {
    target: { value: 'Renamed' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'com_ui_agent_graphs_save' }));
  expect(mockGetValues('subagents.graphsEnabled')).toBeUndefined();
});

const chain = (type: string, start: number, count: number) => {
  const agent_ids = Array.from({ length: count }, (_, index) => `member-${start + index}`);
  return {
    type,
    name: type,
    description: 'Work',
    agent_ids,
    entry_agent_id: agent_ids[0],
    result_agent_id: agent_ids[count - 1],
    edges: agent_ids
      .slice(1)
      .map((id, index) => ({ from: agent_ids[index], to: id, edgeType: 'direct' as const })),
  };
};
test.each([49, 50])('validates unique graph members including ordinary targets at %s', (count) => {
  const first = chain('first', 0, 25);
  const second = chain('second', 25, count - 25);
  const subagents = { ...initialSubagents, agent_ids: ['ordinary'], graphs: [first, second] };
  render(<Harness subagents={subagents} />);
  fireEvent.click(screen.getAllByRole('button', { name: 'com_ui_agent_graphs_edit' })[1]);
  /** The label lookup is O(labels x elements) in jsdom and took 13 seconds on this graph; the label's
   * own `control` is the same input without it. */
  const name = screen.getByText('com_ui_agent_graphs_name', { selector: 'label' });
  fireEvent.change((name as HTMLLabelElement).control as HTMLInputElement, {
    target: { value: 'Changed second' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'com_ui_agent_graphs_save' }));
  if (count === 50) {
    expect(screen.getByRole('alert')).toBeVisible();
    expect(mockGetValues('subagents')).toEqual(subagents);
  } else expect(mockGetValues('subagents.graphs.1.name')).toBe('Changed second');
});

test('removing a legacy team never promotes remaining definitions to the new capability', () => {
  mockAgentsConfig.capabilities = [AgentCapabilities.subagent_graphs];
  const other = { ...team, type: 'other' };
  const subagents = { enabled: true, graphs: [team, other] };
  render(<Harness subagents={subagents} />);
  fireEvent.click(screen.getAllByRole('button', { name: 'com_ui_agent_graphs_remove' })[0]);
  expect(mockGetValues('subagents.graphsEnabled')).toBeUndefined();
  expect(mockGetValues('subagents.graphs')).toEqual([other]);
});

test('graph-only sharing changes neither activation choice nor unrelated settings', () => {
  const previous = mockAgentsConfig;
  mockAgentsConfig = {
    capabilities: [AgentCapabilities.subagent_graphs],
    fileSharing: {
      enabled: true,
      maxFiles: 100,
      allowSiblingSharing: false,
      maxPrivateBytes: 268435456,
      ttlMs: 3600000,
    },
  };
  try {
    render(<Harness />);
    fireEvent.click(screen.getByRole('switch', { name: 'com_ui_agent_subagents_share_files' }));
    expect(mockGetValues('subagents')).toEqual({ ...initialSubagents, shareFiles: true });
    fireEvent.click(screen.getByRole('switch', { name: 'com_ui_agent_subagents_share_files' }));
    expect(mockGetValues('subagents')).toEqual({ ...initialSubagents, shareFiles: false });
    expect(mockGetValues('edges')).toEqual([
      { from: 'parent', to: 'handoff', edgeType: 'handoff' },
    ]);
  } finally {
    mockAgentsConfig = previous;
  }
});

test('graph sharing is hidden when endpoint file sharing is disabled', () => {
  render(<Harness />);
  expect(screen.queryByRole('switch', { name: 'com_ui_agent_subagents_share_files' })).toBeNull();
});

test.each(
  [undefined, false, true].flatMap((graphsEnabled) =>
    [false, true].flatMap((enabled) =>
      [false, true].flatMap((shareFiles) =>
        [false, true].map((last) => ({ graphsEnabled, enabled, shareFiles, last })),
      ),
    ),
  ),
)(
  'removal clears only the final graph activation and preserves sharing and ordinary settings: %j',
  ({ graphsEnabled, enabled, shareFiles, last }) => {
    const other = { ...team, type: 'other' };
    const subagents = {
      enabled,
      ...(graphsEnabled == null ? {} : { graphsEnabled }),
      allowSelf: false,
      agent_ids: ['child'],
      shareFiles,
      graphs: last ? [team] : [team, other],
    };
    render(<Harness subagents={subagents} />);
    fireEvent.click(screen.getAllByRole('button', { name: 'com_ui_agent_graphs_remove' })[0]);
    const saved = mockGetValues('subagents');
    expect(saved).toEqual({
      ...subagents,
      ...(last ? { graphsEnabled: false } : {}),
      graphs: last ? [] : [other],
    });
    const projected = resolveSubagents(saved, mockAgentsConfig.capabilities);
    expect(projected?.enabled).toBe(enabled || (!last && (graphsEnabled ?? enabled)));
    expect(projected?.allowSelf).toBe(false);
    expect(projected?.agent_ids).toEqual(enabled ? ['child'] : []);
    expect(projected?.shareFiles).toBe(shareFiles);
    expect(projected?.graphs).toEqual(!last && (graphsEnabled ?? enabled) ? [other] : []);
    expect(screen.queryByRole('switch', { name: 'com_ui_agent_graphs_enable' }) != null).toBe(
      !last,
    );
    expect(mockGetValues('edges')).toEqual([
      { from: 'parent', to: 'handoff', edgeType: 'handoff' },
    ]);
  },
);
