import React from 'react';
import { I18nextProvider } from 'react-i18next';
import { render, screen, within } from '@testing-library/react';
import type { TEndpointsConfig, TInsightsModel, TInsightsResponse } from 'librechat-data-provider';
import { Agents, Models } from '../Usage';
import i18n from '~/locales/i18n';
import Rhythm from '../Rhythm';

jest.unmock('react-i18next');

const quiet = {
  totalUsers: 0,
  totalConversations: 0,
  totalMessages: 0,
  totalTokens: 0,
  totalCost: null,
  newUsers: null,
};

const emptyHeatmap = () => Array.from({ length: 7 }, () => Array<number>(24).fill(0));

const base: TInsightsResponse = {
  scope: 'all',
  agents: [],
  range: { from: '2026-12-02T00:00:00.000Z', to: '2026-12-08T12:00:00.000Z', bucket: 'day' },
  summary: quiet,
  previous: quiet,
  timeline: [],
  previousTimeline: [],
  models: [],
  endpoints: [],
  topAgents: [],
  heatmap: emptyHeatmap(),
  quality: { responses: 0, errors: 0, positive: 0, negative: 0 },
  topUsers: [],
  churnedUsers: [],
};

const model = (name: string, cost: number): TInsightsModel => ({
  model: name,
  messages: 1,
  promptTokens: 0,
  completionTokens: 0,
  totalTokens: 0,
  cost,
});

function show(node: React.ReactElement) {
  return render(<I18nextProvider i18n={i18n}>{node}</I18nextProvider>);
}

describe('Insights cards', () => {
  it('omits Other for floating-point rounding noise, and keeps it for real sub-cent spend', () => {
    const baseCosts = [0.0003, 0.0007, 0.0011];
    let totalCost = 0;
    const perModel = [0, 0, 0];
    for (let i = 0; i < 20_000; i += 1) {
      const slot = i % 3;
      const charge = baseCosts[slot] + (i % 7) * 0.00001;
      totalCost += charge;
      perModel[slot] += charge;
    }

    const view = show(
      <Models
        locale="en"
        data={{
          ...base,
          summary: { ...quiet, totalCost },
          models: [
            model('gpt-4.1', perModel[0]),
            model('gpt-4.1-mini', perModel[1]),
            model('gpt-4.1-nano', perModel[2]),
          ],
        }}
      />,
    );
    const card = () => screen.getByRole('region', { name: 'Spend by model' });
    expect(within(card()).getByText('gpt-4.1')).toBeInTheDocument();
    expect(within(card()).getByText('gpt-4.1-mini')).toBeInTheDocument();
    expect(within(card()).getByText('gpt-4.1-nano')).toBeInTheDocument();
    expect(within(card()).queryByText('Other')).not.toBeInTheDocument();

    // More than four models with sub-cent spend in the fifth still shows Other.
    view.rerender(
      <I18nextProvider i18n={i18n}>
        <Models
          locale="en"
          data={{
            ...base,
            summary: { ...quiet, totalCost: 4.001 },
            models: [
              model('m1', 1),
              model('m2', 1),
              model('m3', 1),
              model('m4', 1),
              model('m5', 0.001),
            ],
          }}
        />
      </I18nextProvider>,
    );
    expect(within(card()).getByText('Other')).toBeInTheDocument();

    // Spend not accounted for by named models (e.g. trimmed list), even under one cent, shows Other.
    view.rerender(
      <I18nextProvider i18n={i18n}>
        <Models
          locale="en"
          data={{
            ...base,
            summary: { ...quiet, totalCost: 0.071 },
            models: [model('gpt-4.1', 0.06), model('gpt-4.1-mini', 0.01)],
          }}
        />
      </I18nextProvider>,
    );
    expect(within(card()).getByText('Other')).toBeInTheDocument();
  });

  it('uses singular for one message and plural for zero or multiple messages in When people chat', () => {
    const single = emptyHeatmap();
    single[1][9] = 1;
    const view = show(<Rhythm locale="en" data={{ ...base, heatmap: single }} />);
    const card = () => screen.getByRole('region', { name: 'When people chat' });
    expect(within(card()).getByText(/^Monday at 9:00\sAM: 1 message$/)).toBeInTheDocument();

    const many = emptyHeatmap();
    many[1][9] = 1234;
    view.rerender(
      <I18nextProvider i18n={i18n}>
        <Rhythm locale="en" data={{ ...base, heatmap: many }} />
      </I18nextProvider>,
    );
    expect(within(card()).getByText(/^Monday at 9:00\sAM: 1,234 messages$/)).toBeInTheDocument();

    expect(
      i18n.t('com_insights_rhythm_cell', {
        day: 'Monday',
        time: '9:00 AM',
        messages: '0',
        count: 0,
      }),
    ).toBe('Monday at 9:00 AM: 0 messages');
  });

  it('shows readable labels for unavailable agents and custom endpoint display names', () => {
    const endpointsConfig = {
      Acme: { modelLabels: { 'acme-1': 'Acme Pro' } },
    } as unknown as TEndpointsConfig;
    show(
      <>
        <Agents
          locale="en"
          data={{
            ...base,
            topAgents: [
              { id: 'agent_live', name: 'Support Coach', conversations: 3, users: 2 },
              { id: 'agent_deleted', name: '', conversations: 1, users: 1 },
            ],
          }}
        />
        <Models
          locale="en"
          endpointsConfig={endpointsConfig}
          data={{
            ...base,
            quality: { ...base.quality, responses: 3 },
            models: [
              { model: 'acme-1', endpoint: 'Acme', messages: 2, cost: null },
              { model: '', unavailableAgent: true, messages: 1, cost: null },
            ],
          }}
        />
      </>,
    );
    const topAgents = screen.getByRole('region', { name: 'Top agents' });
    expect(within(topAgents).getByText('Support Coach')).toBeInTheDocument();
    expect(within(topAgents).getByText('Unavailable agent')).toBeInTheDocument();
    expect(within(topAgents).queryByText('agent_deleted')).not.toBeInTheDocument();

    const byModel = screen.getByRole('region', { name: 'Responses by model' });
    expect(within(byModel).getByText('Acme Pro')).toBeInTheDocument();
    expect(within(byModel).getByText('Unavailable agent')).toBeInTheDocument();
  });
});
