import React from 'react';
import userEvent from '@testing-library/user-event';
import { EModelEndpoint } from 'librechat-data-provider';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Endpoint, SelectedValues } from '~/common';
import { EndpointModelItem } from '../EndpointModelItem';
import { CustomMenu } from '../../CustomMenu';

const mockHandleSelectModel = jest.fn();
const mockSelectedValues: SelectedValues = { endpoint: '', model: '', modelSpec: '' };

jest.mock('~/components/Chat/Menus/Endpoints/ModelSelectorContext', () => ({
  useModelSelectorContext: () => ({
    handleSelectModel: mockHandleSelectModel,
    selectedValues: mockSelectedValues,
    endpointsConfig: {},
  }),
}));

const LONG_MODEL_ID = 'gpt-5-enterprise-ultra-long-model-identifier-2026-12-01-preview';
const SHORT_MODEL_ID = 'gpt-4o';
const TRIGGER_LABEL = 'Models';

const openAIEndpoint: Endpoint = {
  value: EModelEndpoint.openAI,
  label: 'OpenAI',
  hasModels: true,
  models: [{ name: LONG_MODEL_ID }, { name: SHORT_MODEL_ID }],
  icon: null,
};

describe('EndpointModelItem RTL directionality and overflow tooltip in real CustomMenu', () => {
  it('sets dir=ltr for technical model IDs and dir=auto for agent display names', async () => {
    const arabicAgentName = 'نور الهدى عبد الرحمن — مساعد تحليل البيانات';
    const agentsEndpoint: Endpoint = {
      value: EModelEndpoint.agents,
      label: 'Agents',
      hasModels: true,
      models: [{ name: 'agent_1' }],
      agentNames: { agent_1: arabicAgentName },
      icon: null,
    };

    render(
      <CustomMenu defaultOpen trigger={<button type="button">{TRIGGER_LABEL}</button>}>
        <EndpointModelItem
          modelId={LONG_MODEL_ID}
          endpoint={openAIEndpoint}
          isFavorite={false}
          onToggleFavorite={jest.fn()}
        />
        <EndpointModelItem
          modelId="agent_1"
          endpoint={agentsEndpoint}
          isFavorite={false}
          onToggleFavorite={jest.fn()}
        />
      </CustomMenu>,
    );

    const modelSpan = await screen.findByText(LONG_MODEL_ID);
    expect(modelSpan).toHaveAttribute('dir', 'ltr');
    expect(modelSpan).not.toHaveAttribute('title');
    expect(modelSpan).not.toHaveAttribute('tabindex');

    const agentSpan = screen.getByText(arabicAgentName);
    expect(agentSpan).toHaveAttribute('dir', 'auto');
    expect(agentSpan).not.toHaveAttribute('title');
  });

  it('reveals truncated tooltip via real ArrowDown menu navigation and activates only the focused row Pin tab stop', async () => {
    const user = userEvent.setup();
    render(
      <CustomMenu trigger={<button type="button">{TRIGGER_LABEL}</button>}>
        <EndpointModelItem
          modelId={LONG_MODEL_ID}
          endpoint={openAIEndpoint}
          isGlobal={true}
          isFavorite={false}
          onToggleFavorite={jest.fn()}
        />
        <EndpointModelItem
          modelId={SHORT_MODEL_ID}
          endpoint={openAIEndpoint}
          isFavorite={false}
          onToggleFavorite={jest.fn()}
        />
      </CustomMenu>,
    );

    const trigger = screen.getByRole('button', { name: 'Models' });
    act(() => trigger.focus());
    await user.keyboard('{Enter}');

    const items = await screen.findAllByRole('menuitem');
    expect(items).toHaveLength(2);
    const [longItem, shortItem] = items;
    const longLabel = within(longItem).getByText(LONG_MODEL_ID);
    const shortLabel = within(shortItem).getByText(SHORT_MODEL_ID);
    const longPin = within(longItem).getByRole('button', { name: 'Pin' });
    const shortPin = within(shortItem).getByRole('button', { name: 'Pin' });

    Object.defineProperty(longLabel, 'clientWidth', { value: 180, configurable: true });
    Object.defineProperty(longLabel, 'scrollWidth', { value: 440, configurable: true });
    Object.defineProperty(shortLabel, 'clientWidth', { value: 180, configurable: true });
    Object.defineProperty(shortLabel, 'scrollWidth', { value: 120, configurable: true });

    // Opening via Enter focuses item 0; ArrowDown moves to the unclipped item without opening a
    // tooltip for the short label, and real useActiveItem moves the Pin tab stop to shortItem.
    await waitFor(() => expect(longItem).toHaveFocus());
    await user.keyboard('{ArrowDown}');
    await waitFor(() => expect(shortItem).toHaveFocus());
    await waitFor(() => expect(shortPin).toHaveAttribute('tabindex', '0'));
    expect(longPin).toHaveAttribute('tabindex', '-1');
    expect(screen.queryByRole('tooltip')).toBeNull();

    // ArrowUp back to the overflowing item opens its tooltip and restores longItem's Pin tab stop.
    await user.keyboard('{ArrowUp}');
    await waitFor(() => expect(longItem).toHaveFocus());
    await waitFor(() => expect(longPin).toHaveAttribute('tabindex', '0'));
    expect(shortPin).toHaveAttribute('tabindex', '-1');
    expect(await screen.findByRole('tooltip')).toHaveTextContent(LONG_MODEL_ID);

    // ArrowDown away from the overflowing item dismisses its tooltip.
    await user.keyboard('{ArrowDown}');
    await waitFor(() => expect(shortItem).toHaveFocus());
    await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());
  });

  it('preserves combobox virtual focus, Pin tab reachability, and overflow tooltip gating in searchable menus', async () => {
    const user = userEvent.setup();
    render(
      <CustomMenu
        defaultOpen
        searchValue=""
        onSearch={jest.fn()}
        combobox={<input aria-label="Search models" />}
        trigger={<button type="button">{TRIGGER_LABEL}</button>}
      >
        <EndpointModelItem
          modelId={LONG_MODEL_ID}
          endpoint={openAIEndpoint}
          isFavorite={false}
          onToggleFavorite={jest.fn()}
        />
        <EndpointModelItem
          modelId={SHORT_MODEL_ID}
          endpoint={openAIEndpoint}
          isFavorite={false}
          onToggleFavorite={jest.fn()}
        />
      </CustomMenu>,
    );

    const search = await screen.findByRole('combobox', { name: 'Search models' });
    const options = await screen.findAllByRole('option');
    expect(options).toHaveLength(2);
    const [longOption, shortOption] = options;
    const longLabel = within(longOption).getByText(LONG_MODEL_ID);
    const shortLabel = within(shortOption).getByText(SHORT_MODEL_ID);
    const longPin = within(longOption).getByRole('button', { name: 'Pin' });
    const shortPin = within(shortOption).getByRole('button', { name: 'Pin' });

    Object.defineProperty(longLabel, 'clientWidth', { value: 180, configurable: true });
    Object.defineProperty(longLabel, 'scrollWidth', { value: 440, configurable: true });
    Object.defineProperty(shortLabel, 'clientWidth', { value: 180, configurable: true });
    Object.defineProperty(shortLabel, 'scrollWidth', { value: 120, configurable: true });

    // Virtual focus via ArrowDown keeps DOM focus on the combobox while updating data-active-item,
    // enabling the active row's Pin button for Tab, and revealing the truncated model tooltip.
    act(() => search.focus());
    await user.keyboard('{ArrowDown}');
    expect(search).toHaveFocus();
    await waitFor(() => expect(longOption).toHaveAttribute('data-active-item', 'true'));
    await waitFor(() => expect(longPin).toHaveAttribute('tabindex', '0'));
    expect(shortPin).toHaveAttribute('tabindex', '-1');
    expect(await screen.findByRole('tooltip')).toHaveTextContent(LONG_MODEL_ID);

    // ArrowDown to the unclipped option dismisses the previous tooltip and moves the Pin tab stop.
    await user.keyboard('{ArrowDown}');
    expect(search).toHaveFocus();
    await waitFor(() => expect(shortOption).toHaveAttribute('data-active-item', 'true'));
    await waitFor(() => expect(shortPin).toHaveAttribute('tabindex', '0'));
    expect(longPin).toHaveAttribute('tabindex', '-1');
    await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());

    // ArrowUp back to the overflowing option reopens its tooltip, and Tab lands straight on Pin.
    await user.keyboard('{ArrowUp}');
    await waitFor(() => expect(longOption).toHaveAttribute('data-active-item', 'true'));
    expect(await screen.findByRole('tooltip')).toHaveTextContent(LONG_MODEL_ID);

    await user.keyboard('{Tab}');
    expect(longPin).toHaveFocus();
    await waitFor(() => {
      const tooltips = screen.queryAllByRole('tooltip').map((node) => node.textContent);
      expect(tooltips).not.toContain(LONG_MODEL_ID);
    });
  });

  it('keeps keyboard focus in the menu when a pin moves its row to another group', async () => {
    const user = userEvent.setup();
    function Grouped() {
      const [pinned, setPinned] = React.useState<string[]>([]);
      const toggle = (id: string) =>
        setPinned((ids) => (ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]));
      const row = (id: string) => (
        <EndpointModelItem
          key={id}
          modelId={id}
          endpoint={openAIEndpoint}
          isFavorite={pinned.includes(id)}
          onToggleFavorite={toggle}
        />
      );
      return (
        <CustomMenu
          defaultOpen
          searchValue=""
          onSearch={jest.fn()}
          combobox={<input aria-label="Search models" />}
          trigger={<button type="button">{TRIGGER_LABEL}</button>}
        >
          <div>{pinned.map(row)}</div>
          <div>{[LONG_MODEL_ID, SHORT_MODEL_ID].filter((id) => !pinned.includes(id)).map(row)}</div>
        </CustomMenu>
      );
    }
    render(<Grouped />);

    const search = await screen.findByRole('combobox', { name: 'Search models' });
    act(() => search.focus());
    await user.keyboard('{ArrowDown}{ArrowDown}');
    const short = screen.getAllByRole('option')[1];
    await waitFor(() => expect(short).toHaveAttribute('data-active-item', 'true'));
    await user.keyboard('{Tab}');
    expect(within(short).getByRole('button', { name: 'Pin' })).toHaveFocus();

    await user.keyboard('{Enter}');
    await waitFor(() => expect(search).toHaveFocus());
    const moved = screen.getAllByRole('option')[0];
    expect(moved).toHaveTextContent(SHORT_MODEL_ID);
    await waitFor(() => expect(moved).toHaveAttribute('data-active-item', 'true'));
  });

  it('opens tooltip on pointer hover only when the model label overflows', async () => {
    jest.useFakeTimers();
    const settle = (ms: number) =>
      act(async () => {
        jest.advanceTimersByTime(ms);
      });
    try {
      render(
        <CustomMenu defaultOpen trigger={<button type="button">{TRIGGER_LABEL}</button>}>
          <EndpointModelItem
            modelId={LONG_MODEL_ID}
            endpoint={openAIEndpoint}
            isFavorite={false}
            onToggleFavorite={jest.fn()}
          />
          <EndpointModelItem
            modelId={SHORT_MODEL_ID}
            endpoint={openAIEndpoint}
            isFavorite={false}
            onToggleFavorite={jest.fn()}
          />
        </CustomMenu>,
      );

      const [longItem, shortItem] = screen.getAllByRole('menuitem');
      const longLabel = within(longItem).getByText(LONG_MODEL_ID);
      const shortLabel = within(shortItem).getByText(SHORT_MODEL_ID);

      Object.defineProperty(longLabel, 'clientWidth', { value: 180, configurable: true });
      Object.defineProperty(longLabel, 'scrollWidth', { value: 440, configurable: true });
      Object.defineProperty(shortLabel, 'clientWidth', { value: 180, configurable: true });
      Object.defineProperty(shortLabel, 'scrollWidth', { value: 120, configurable: true });

      fireEvent.mouseEnter(shortItem);
      fireEvent.mouseMove(shortItem, { screenX: 10, screenY: 10 });
      await settle(600);
      expect(screen.queryByRole('tooltip')).toBeNull();

      fireEvent.mouseEnter(longItem);
      fireEvent.mouseMove(longItem, { screenX: 25, screenY: 10 });
      await settle(600);
      expect(screen.getByRole('tooltip')).toHaveTextContent(LONG_MODEL_ID);
    } finally {
      jest.runOnlyPendingTimers();
      jest.useRealTimers();
    }
  });
});
