/**
 * @jest-environment jsdom
 */
import { useState } from 'react';
import { Controller, useForm } from 'react-hook-form';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { UseFormReturn } from 'react-hook-form';
import type { AgentForm } from '~/common';
import { FooterSlotContext } from '../../Tools/ItemDialog/slot';
import AgentSubagents from '../AgentSubagents';

let mockSelectAgent: ((agentId: string) => void) | undefined;
let mockGetValues: UseFormReturn<AgentForm>['getValues'] | undefined;
const mockSubmit = jest.fn();

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  Switch: ({
    checked,
    onCheckedChange,
    'aria-label': label,
  }: {
    checked: boolean;
    onCheckedChange: (value: boolean) => void;
    'aria-label': string;
  }) => (
    <button
      type="button"
      role="switch"
      aria-label={label}
      aria-checked={checked}
      onClick={() => onCheckedChange(!checked)}
    />
  ),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

jest.mock('../AgentList', () => ({
  AddAgentSelect: ({ onSelect }: { onSelect: (agentId: string) => void }) => {
    mockSelectAgent = onSelect;
    return null;
  },
  useSelectableAgents: () => ({ options: [], getAgent: () => undefined }),
}));

jest.mock('../ui', () => ({
  ToggleSetting: ({
    label,
    checked,
    onCheckedChange,
  }: {
    label: string;
    checked: boolean;
    onCheckedChange: (checked: boolean) => void;
  }) => (
    <button
      type="button"
      role="switch"
      aria-label={label}
      aria-checked={checked}
      onClick={() => onCheckedChange(!checked)}
    />
  ),
}));

describe('AgentSubagents', () => {
  beforeEach(() => {
    mockSelectAgent = undefined;
    mockGetValues = undefined;
    mockSubmit.mockReset();
  });

  function Harness({
    fileSharingEnabled = false,
    initialSubagents,
  }: {
    fileSharingEnabled?: boolean;
    initialSubagents?: AgentForm['subagents'];
  }) {
    const methods = useForm<AgentForm>({
      defaultValues: {
        subagents: initialSubagents ?? {
          enabled: true,
          allowSelf: false,
          agent_ids: [],
        },
      },
    });
    mockGetValues = methods.getValues;
    const [slot, setSlot] = useState<HTMLDivElement | null>(null);

    return (
      <form aria-label="agent form" onSubmit={methods.handleSubmit(mockSubmit)}>
        <div ref={setSlot} />
        <FooterSlotContext.Provider value={slot}>
          <Controller
            name="subagents"
            control={methods.control}
            render={({ field }) => (
              <AgentSubagents
                field={field}
                currentAgentId="parent"
                maxSubagents={10}
                fileSharingEnabled={fileSharingEnabled}
              />
            )}
          />
        </FooterSlotContext.Provider>
      </form>
    );
  }

  it('removes only the marked agents from the dialog footer', () => {
    render(
      <Harness initialSubagents={{ enabled: true, allowSelf: true, agent_ids: ['a', 'b', 'c'] }} />,
    );
    expect(
      screen.queryByRole('button', { name: 'com_ui_agent_subagents_remove_marked' }),
    ).toBeNull();
    const marks = screen.getAllByRole('checkbox', { name: 'com_ui_agent_subagents_remove' });
    fireEvent.click(marks[0]);
    fireEvent.click(marks[2]);
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_agent_subagents_remove_marked' }));
    expect(mockGetValues?.('subagents')?.agent_ids).toEqual(['b']);
  });

  it('turning subagents off takes the marked removal away instead of re-enabling them', () => {
    render(<Harness initialSubagents={{ enabled: true, agent_ids: ['a', 'b'] }} />);
    fireEvent.click(screen.getAllByRole('checkbox', { name: 'com_ui_agent_subagents_remove' })[0]);
    fireEvent.click(screen.getByRole('switch', { name: 'com_ui_agent_subagents_enable' }));
    expect(
      screen.queryByRole('button', { name: 'com_ui_agent_subagents_remove_marked' }),
    ).toBeNull();
    expect(mockGetValues?.('subagents')?.enabled).toBe(false);
  });

  it('commits a selected agent before an immediate form submit', async () => {
    render(<Harness />);

    act(() => {
      mockSelectAgent?.('child');
      fireEvent.submit(screen.getByRole('form', { name: 'agent form' }));
    });

    expect(mockGetValues?.('subagents')).toEqual({
      enabled: true,
      allowSelf: false,
      agent_ids: ['child'],
    });
    await waitFor(() =>
      expect(mockSubmit).toHaveBeenCalledWith(
        expect.objectContaining({
          subagents: {
            enabled: true,
            allowSelf: false,
            agent_ids: ['child'],
          },
        }),
        expect.anything(),
      ),
    );
  });

  it('uses the semantic warning role for an empty configuration', () => {
    render(<Harness />);

    expect(screen.getByText('com_ui_agent_subagents_empty')).toHaveClass('text-text-warning');
  });

  it('keeps file sharing unavailable until the deployment enables it', () => {
    const initialSubagents = { enabled: true, shareFiles: true, agent_ids: ['child'] };
    render(<Harness initialSubagents={initialSubagents} />);

    expect(
      screen.queryByRole('switch', { name: 'com_ui_agent_subagents_share_files' }),
    ).not.toBeInTheDocument();
    expect(mockGetValues?.('subagents')).toEqual(initialSubagents);
  });

  it('saves the opt-in immediately while preserving the configured roster', async () => {
    render(
      <Harness
        fileSharingEnabled
        initialSubagents={{ enabled: true, allowSelf: false, agent_ids: ['child'] }}
      />,
    );
    const sharing = screen.getByRole('switch', { name: 'com_ui_agent_subagents_share_files' });
    expect(sharing).toHaveAttribute('aria-checked', 'false');

    fireEvent.click(sharing);
    fireEvent.submit(screen.getByRole('form', { name: 'agent form' }));

    await waitFor(() =>
      expect(mockSubmit).toHaveBeenCalledWith(
        expect.objectContaining({
          subagents: {
            enabled: true,
            allowSelf: false,
            shareFiles: true,
            agent_ids: ['child'],
          },
        }),
        expect.anything(),
      ),
    );

    fireEvent.click(sharing);
    expect(mockGetValues?.('subagents.shareFiles')).toBe(false);
  });
  it('keeps legacy teams on their original capability through an enable-toggle round trip', () => {
    const team = {
      type: 'legacy',
      name: 'Legacy',
      description: 'Work',
      agent_ids: ['child'],
      entry_agent_id: 'child',
      result_agent_id: 'child',
      edges: [],
    };
    const initial = { enabled: true, allowSelf: false, agent_ids: [], graphs: [team] };
    render(<Harness initialSubagents={initial} />);
    const enable = screen.getByRole('switch', { name: 'com_ui_agent_subagents_enable' });
    fireEvent.click(enable);
    expect(mockGetValues?.('subagents')).toEqual({ ...initial, enabled: false });
    fireEvent.click(enable);
    expect(mockGetValues?.('subagents')).toEqual(initial);
  });
});
