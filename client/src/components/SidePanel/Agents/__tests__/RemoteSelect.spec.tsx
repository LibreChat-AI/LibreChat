import userEvent from '@testing-library/user-event';
import { FormProvider, useForm } from 'react-hook-form';
import { act, render, screen, waitFor } from '@testing-library/react';
import { EModelEndpoint, dataService } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Agent } from 'librechat-data-provider';
import type { AgentForm } from '~/common';
import { getRemoteChoice } from '../remote';
import RemoteSelect from '../RemoteSelect';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return { ...actual, dataService: { ...actual.dataService, getA2AAgent: jest.fn() } };
});

const endpoints = {
  [EModelEndpoint.agents]: { order: 0, a2aAgents: [{ id: 'travel', label: 'Travel desk' }] },
};

function Harness({ saved, ...stored }: { saved?: string } & Partial<Agent>) {
  const initial = saved ? { id: saved, protocolVersion: 1 as const } : null;
  const agent = { ...stored, sdk_runtime: initial } as AgentForm['agent'];
  const methods = useForm<AgentForm>({
    defaultValues: { ...stored, agent, sdk_runtime: initial } as Partial<AgentForm>,
  });
  const binding = methods.watch('sdk_runtime');
  return (
    <QueryClientProvider client={new QueryClient({ logger: { ...console, error: () => {} } })}>
      <FormProvider {...methods}>
        <RemoteSelect choice={getRemoteChoice(endpoints, binding)} />
        <output>{JSON.stringify(binding)}</output>
      </FormProvider>
    </QueryClientProvider>
  );
}

const card = { name: 'Travel', description: 'Books trains', host: 'travel.example' };
const getCard = jest.mocked(dataService.getA2AAgent);

beforeEach(() => getCard.mockReset());

const pick = async (name: string) => {
  await userEvent.click(screen.getByRole('combobox', { name: /Runs on/ }));
  await userEvent.click(await screen.findByRole('option', { name }));
};

describe('RemoteSelect', () => {
  it('starts on a model and asks no remote agent', () => {
    render(<Harness />);
    expect(screen.getByRole('combobox', { name: /A model you set up here/ })).toBeInTheDocument();
    expect(getCard).not.toHaveBeenCalled();
  });

  it('names the dropdown, and leaves no label without a control', () => {
    const { container } = render(<Harness />);
    expect(screen.getByRole('combobox', { name: /^Runs on/ })).toBeInTheDocument();
    const loose = [...container.querySelectorAll('label')].filter((label) => label.control == null);
    expect(loose).toEqual([]);
  });

  it('says that it checks, then what the card says', async () => {
    let answer: (value: typeof card) => void = () => undefined;
    getCard.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    render(<Harness />);
    await pick('Travel desk');
    expect(await screen.findByText('Checking Travel desk…')).toBeInTheDocument();
    answer(card);
    expect(await screen.findByText('Books trains')).toBeInTheDocument();
    expect(screen.getByText('(travel.example)')).toBeInTheDocument();
    expect(screen.getByText('{"id":"travel","protocolVersion":1}')).toBeInTheDocument();
  });

  it('keeps the choice when the agent is unreachable, and asks again on request', async () => {
    getCard.mockRejectedValueOnce(new Error('503')).mockResolvedValue(card);
    render(<Harness saved="travel" />);
    expect(await screen.findByRole('alert')).toHaveTextContent(/could not be reached/);
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Books trains')).toBeInTheDocument();
    expect(getCard).toHaveBeenCalledTimes(2);
  });

  it('waits out the server cooldown before enabling Retry again', async () => {
    jest.useFakeTimers();
    try {
      const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
      getCard
        .mockRejectedValueOnce({ response: { status: 503, data: { retryAfterSeconds: 3 } } })
        .mockResolvedValue(card);
      render(<Harness saved="travel" />);

      expect(await screen.findByRole('alert')).toHaveTextContent(/could not be reached/);
      const retry = screen.getByRole('button', { name: 'Retry in 3s' });
      expect(retry).toBeDisabled();
      expect(screen.getByRole('alert')).not.toHaveTextContent(/3s/);

      act(() => {
        jest.advanceTimersByTime(2000);
      });
      expect(screen.getByRole('button', { name: 'Retry in 1s' })).toBeDisabled();

      act(() => {
        jest.advanceTimersByTime(1000);
      });
      const ready = screen.getByRole('button', { name: 'Retry' });
      expect(ready).toBeEnabled();

      await user.click(ready);
      expect(await screen.findByText('Books trains')).toBeInTheDocument();
    } finally {
      jest.useRealTimers();
    }
  });

  it('says before the save what a switch removes', async () => {
    getCard.mockResolvedValue(card);
    render(
      <Harness
        tools={['get_weather']}
        subagents={{ enabled: true }}
        agent_ids={['agent_2']}
        edges={[{ from: 'agent_1', to: 'agent_3' }]}
      />,
    );
    expect(screen.queryByText(/Saving removes/)).not.toBeInTheDocument();
    await pick('Travel desk');
    expect(
      await screen.findByText(
        'Saving removes these settings from the agent: Tools, Subagents, Handoffs, Chain.',
      ),
    ).toBeInTheDocument();
    await pick('A model you set up here');
    expect(screen.queryByText(/Saving removes/)).not.toBeInTheDocument();
  });

  it('removes nothing from an agent that is a remote one already, but says what stops it', async () => {
    getCard.mockResolvedValue(card);
    render(<Harness saved="travel" tools={['get_weather', 'ask_user_question']} />);
    expect(await screen.findByText(/cannot run with: Tools\./)).toBeInTheDocument();
    expect(screen.queryByText(/Saving removes/)).not.toBeInTheDocument();
  });

  it('names a stored agent that is not listed, until another choice is made', async () => {
    render(<Harness saved="gone" />);
    expect(screen.getByRole('combobox', { name: /gone \(not available\)/ })).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('"gone" is not one of the remote agents');
    expect(getCard).not.toHaveBeenCalled();
    await pick('A model you set up here');
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(screen.getByText('null')).toBeInTheDocument();
  });

  it('keeps the refused-tools warning in sight on an unlisted remote agent that carries tools', async () => {
    render(<Harness saved="gone" tools={['web_search']} />);
    expect(screen.getByRole('alert')).toHaveTextContent('"gone" is not one of the remote agents');
    expect(screen.getByText(/cannot run with: Tools\./)).toBeInTheDocument();
  });
});
