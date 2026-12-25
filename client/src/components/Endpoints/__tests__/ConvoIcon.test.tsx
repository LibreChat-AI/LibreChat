import React from 'react';
import '@testing-library/jest-dom';
import { render, screen, fireEvent } from '@testing-library/react';
import { EModelEndpoint, ProviderId } from 'librechat-data-provider';
import type { Agent, TConversation, TAgentsMap, TEndpointsConfig } from 'librechat-data-provider';
import ConvoIcon from '../ConvoIcon';

const endpointsConfig = {
  [EModelEndpoint.agents]: { order: 0 },
  [EModelEndpoint.anthropic]: { order: 2 },
  [ProviderId.cohere]: { order: 3 },
} as TEndpointsConfig;

const agent = {
  id: 'agent_123',
  name: 'Research Agent',
  avatar: { filepath: '/images/agents/agent_123/avatar.png', source: 'local' },
} as Agent;

const agentsMap = { [agent.id]: agent } as TAgentsMap;

const cohereConversation = { endpoint: ProviderId.cohere } as unknown as TConversation;

const renderIcon = (conversation: TConversation) =>
  render(
    <ConvoIcon
      conversation={conversation}
      endpointsConfig={endpointsConfig}
      agentsMap={agentsMap}
      context="landing"
      size={41}
    />,
  );

describe('ConvoIcon', () => {
  it('renders the provider mark for a first-class endpoint', () => {
    renderIcon({ endpoint: EModelEndpoint.anthropic } as TConversation);

    expect(screen.getByRole('img', { name: 'Anthropic' })).toBeInTheDocument();
  });

  it('keeps the agent avatar rather than provider art', () => {
    renderIcon({
      endpoint: EModelEndpoint.agents,
      agent_id: agent.id,
    } as TConversation);

    expect(screen.getByAltText('Research Agent')).toHaveAttribute(
      'src',
      '/images/agents/agent_123/avatar.png',
    );
  });

  it('falls back to the agent mark when the agent has no avatar', () => {
    renderIcon({
      endpoint: EModelEndpoint.agents,
      agent_id: 'missing_agent',
    } as TConversation);

    expect(screen.queryByRole('img')).not.toBeInTheDocument();
  });

  it('renders Cohere unpadded in every context', () => {
    const { container: landing } = renderIcon(cohereConversation);
    expect(landing.querySelector('[role="img"]')).not.toHaveClass('p-2');

    const { container: nav } = render(
      <ConvoIcon
        conversation={cohereConversation}
        endpointsConfig={endpointsConfig}
        agentsMap={agentsMap}
        context="nav"
        size={20}
      />,
    );
    expect(nav.querySelector('[role="img"]')).not.toHaveClass('p-2');
  });

  it('falls back to an accessible agent mark on avatar load failure and recovers when src updates', () => {
    const { rerender } = render(
      <ConvoIcon
        conversation={{ endpoint: EModelEndpoint.agents, agent_id: agent.id } as TConversation}
        endpointsConfig={endpointsConfig}
        agentsMap={agentsMap}
        context="landing"
        size={41}
      />,
    );

    const img = screen.getByAltText('Research Agent');
    fireEvent.error(img);

    const fallback = screen.getByRole('img', { name: 'Research Agent' });
    expect(fallback.tagName).toBe('SPAN');
    expect(fallback.querySelector('svg')).not.toBeNull();

    const updatedAgentsMap = {
      [agent.id]: {
        ...agent,
        avatar: { filepath: '/images/agents/agent_123/v2.png', source: 'local' },
      },
    } as TAgentsMap;
    rerender(
      <ConvoIcon
        conversation={{ endpoint: EModelEndpoint.agents, agent_id: agent.id } as TConversation}
        endpointsConfig={endpointsConfig}
        agentsMap={updatedAgentsMap}
        context="landing"
        size={41}
      />,
    );
    expect(screen.getByAltText('Research Agent')).toHaveAttribute(
      'src',
      '/images/agents/agent_123/v2.png',
    );
  });

  it('uses object-contain for custom endpoint logos and falls back to the provider mark on failure', () => {
    const customConfig = {
      ...endpointsConfig,
      'My OpenRouter': {
        type: EModelEndpoint.custom,
        providerId: ProviderId.openrouter,
        iconURL: 'https://cdn.example.com/broken-logo.png',
        order: 4,
      },
    } as TEndpointsConfig;

    render(
      <ConvoIcon
        conversation={{ endpoint: 'My OpenRouter' } as unknown as TConversation}
        endpointsConfig={customConfig}
        agentsMap={agentsMap}
        context="landing"
        size={41}
      />,
    );

    const img = screen.getByAltText('My OpenRouter Icon');
    expect(img).toHaveClass('object-contain');
    fireEvent.error(img);
    expect(screen.getByRole('img', { name: 'OpenRouter' })).toBeInTheDocument();
  });
});
