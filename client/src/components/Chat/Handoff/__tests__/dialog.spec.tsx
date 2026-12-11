import React from 'react';
import { dataService } from 'librechat-data-provider';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { render } from 'test/layout-test-utils';
import HandoffDialog from '../Dialog';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return { ...actual, dataService: { ...actual.dataService } };
});

jest.mock('~/data-provider/Agents/queries', () => ({
  useListAgentsQuery: () => ({ data: { data: [{ id: 'agent_test', name: 'Target' }] } }),
}));

const id = '314b8e3d-cab4-4b3f-92e5-88c7a5c6efc0';
const next = '414b8e3d-cab4-4b3f-92e5-88c7a5c6efc0';
const deny = (freshProposal?: true) => ({
  isAxiosError: true,
  response: { status: 403, data: { code: 'HANDOFF_DENIED', freshProposal } },
});

beforeEach(() => sessionStorage.clear());

it.each([
  ['definitive refusal', deny(true), true],
  ['legacy refusal', deny(), false],
  ['lost reply', new Error('connection lost'), false],
] as const)(
  'offers a fresh proposal only after a definitive refusal (%s)',
  async (_, error, fresh) => {
    const propose = jest
      .spyOn(dataService, 'proposeHandoff')
      .mockResolvedValueOnce({
        id,
        messages: [{ messageId: 'anchor', isCreatedByUser: true, text: 'source', parts: [] }],
      })
      .mockResolvedValueOnce({
        id: next,
        messages: [{ messageId: 'anchor', isCreatedByUser: true, text: 'source', parts: [] }],
      });
    const confirm = jest.spyOn(dataService, 'confirmHandoff').mockRejectedValueOnce(error);
    const receipt = jest.spyOn(dataService, 'getHandoffReceipt').mockRejectedValue(deny());
    const onStartFresh = jest.fn();
    render(
      <HandoffDialog
        user="owner"
        conversation="source"
        anchor="anchor"
        lineage={['anchor']}
        onClose={jest.fn()}
        onStartFresh={onStartFresh}
        triggerRef={{ current: null }}
      />,
    );
    async function review() {
      const select = screen.getByRole('combobox');
      const input = screen.getByRole('textbox');
      fireEvent.change(select, { target: { value: 'agent_test' } });
      fireEvent.change(input, { target: { value: 'new input' } });
      fireEvent.click(screen.getByRole('button', { name: /review/i }));
      return screen.findByRole('button', { name: /copy and start/i });
    }
    fireEvent.click(await review());
    await waitFor(() => expect(receipt).toHaveBeenCalled());
    const button = screen.queryByRole('button', { name: /start a new proposal/i });
    if (fresh) {
      expect(button).not.toBeNull();
      fireEvent.click(button!);
      expect(onStartFresh).toHaveBeenCalledTimes(1);
      await review();
      expect(propose).toHaveBeenCalledTimes(2);
    } else {
      expect(button).toBeNull();
      expect(propose).toHaveBeenCalledTimes(1);
    }
    expect(confirm).toHaveBeenCalledTimes(1);
  },
);
