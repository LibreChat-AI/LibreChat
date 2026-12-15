import { useState } from 'react';
import { Controller, useForm } from 'react-hook-form';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { GraphEdge } from 'librechat-data-provider';
import type { UseFormReturn } from 'react-hook-form';
import type { AgentForm } from '~/common';
import { FooterSlotContext } from '../../Tools/ItemDialog/slot';
import AgentHandoffs from '../AgentHandoffs';

let mockSelect: (id: string) => void;
let mockGetValues: UseFormReturn<AgentForm>['getValues'];
const mockSubmit = jest.fn();
const mockHandoffQuery = { data: [], isLoading: false, isError: false, refetch: jest.fn() };
jest.mock('~/data-provider', () => ({ useModelSpecHandoffsQuery: () => mockHandoffQuery }));
afterEach(() => {
  mockHandoffQuery.isLoading = false;
  mockHandoffQuery.isError = false;
});
jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));
jest.mock('../AgentList', () => ({
  AddAgentSelect: ({ onSelect }: { onSelect: (id: string) => void }) => {
    mockSelect = onSelect;
    return null;
  },
  AgentSelectInline: () => null,
  agentIcon: () => null,
  useSelectableAgents: () => ({ options: [], getAgent: () => undefined }),
}));
function Harness({ edges = [] }: { edges?: GraphEdge[] }) {
  const methods = useForm<AgentForm>({ defaultValues: { edges } });
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  mockGetValues = methods.getValues;
  return (
    <form aria-label="agent form" onSubmit={methods.handleSubmit(mockSubmit)}>
      <FooterSlotContext.Provider value={slot}>
        <Controller
          name="edges"
          control={methods.control}
          render={({ field }) => <AgentHandoffs field={field} currentAgentId="parent" />}
        />
      </FooterSlotContext.Provider>
      <div ref={setSlot} />
    </form>
  );
}

test('commits a handoff before immediate submission without touching non-handoff edges', async () => {
  const direct: GraphEdge = { from: 'parent', to: 'other', edgeType: 'direct' };
  render(<Harness edges={[direct]} />);
  act(() => {
    mockSelect('child');
    fireEvent.submit(screen.getByRole('form', { name: 'agent form' }));
  });
  const edges = [direct, { from: 'parent', to: 'child', edgeType: 'handoff' }];
  expect(mockGetValues('edges')).toEqual(edges);
  await waitFor(() =>
    expect(mockSubmit).toHaveBeenCalledWith(expect.objectContaining({ edges }), expect.anything()),
  );
});

test('shows and removes implicit handoffs while retaining implicit fan-out direct edges', () => {
  const implicit: GraphEdge = { from: 'parent', to: 'child', prompt: 'Keep this' };
  const fanout: GraphEdge = { from: 'parent', to: ['left', 'right'] };
  render(<Harness edges={[fanout, implicit]} />);
  expect(screen.getAllByRole('checkbox', { name: 'com_ui_agent_handoff_remove' })).toHaveLength(1);
  expect(screen.queryByRole('button', { name: 'com_ui_agent_handoffs_remove' })).toBeNull();
  fireEvent.click(screen.getByRole('checkbox', { name: 'com_ui_agent_handoff_remove' }));
  expect(mockGetValues('edges')).toEqual([fanout, implicit]);
  fireEvent.click(screen.getByRole('button', { name: 'com_ui_agent_handoffs_remove' }));
  expect(mockGetValues('edges')).toEqual([fanout]);
});

test('announces loading of configured handoff targets', () => {
  mockHandoffQuery.isLoading = true;
  render(<Harness />);
  expect(screen.getByRole('status')).toHaveTextContent('com_ui_loading');
});

test('offers a retry when configured targets fail to load', () => {
  mockHandoffQuery.isError = true;
  render(<Harness />);
  expect(screen.getByRole('alert')).toHaveTextContent('com_ui_agent_handoff_load_error');
  fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
  expect(mockHandoffQuery.refetch).toHaveBeenCalled();
});

test('clearing a saved prompt keeps Pass content on so it can be rewritten', () => {
  render(<Harness edges={[{ from: 'parent', to: 'child', prompt: 'Old' }]} />);
  const prompt = screen.getByRole('textbox', { name: 'com_ui_agent_handoff_prompt' });
  fireEvent.change(prompt, { target: { value: '' } });
  expect(screen.getByRole('textbox', { name: 'com_ui_agent_handoff_prompt' })).toBeInTheDocument();
  fireEvent.change(screen.getByRole('textbox', { name: 'com_ui_agent_handoff_prompt' }), {
    target: { value: 'New' },
  });
  expect(mockGetValues('edges')).toEqual([{ from: 'parent', to: 'child', prompt: 'New' }]);
});
