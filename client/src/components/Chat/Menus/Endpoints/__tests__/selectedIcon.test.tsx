import React from 'react';
import '@testing-library/jest-dom';
import { render, screen, fireEvent } from '@testing-library/react';
import { EModelEndpoint, ProviderId } from 'librechat-data-provider';
import type { TEndpointsConfig } from 'librechat-data-provider';
import type { Endpoint } from '~/common';
import { getSelectedIcon } from '../utils';

const ollama: Endpoint = {
  value: 'Ollama',
  label: 'Ollama',
  hasModels: true,
  icon: <span />,
};

const endpointsConfig = {
  Ollama: { order: 1, providerId: ProviderId.ollama },
} as unknown as TEndpointsConfig;

const renderSelected = (model: string) =>
  render(
    <>
      {getSelectedIcon({
        mappedEndpoints: [ollama],
        selectedValues: { endpoint: 'Ollama', model, modelSpec: '' },
        modelSpecs: [],
        endpointsConfig,
      })}
    </>,
  );

describe('getSelectedIcon', () => {
  it('shows the maker of a model the endpoint only hosts', () => {
    renderSelected('gemma4:12b-it-qat');
    expect(screen.getByRole('img', { name: 'Gemma' })).toBeInTheDocument();
  });

  it('keeps the endpoint icon for a model with no known maker', () => {
    renderSelected('starcoder2:15b');
    expect(screen.getByRole('img', { name: 'Ollama' })).toBeInTheDocument();
  });

  it('falls back to the endpoint icon when a selected agent avatar fails to load and recovers on src change', () => {
    const agentsEndpoint: Endpoint = {
      value: EModelEndpoint.agents,
      label: 'My Agents',
      hasModels: true,
      icon: <span data-testid="agent-fallback" />,
      modelIcons: { agent_1: '/images/broken-agent.png' },
    };

    const { container, rerender } = render(
      <>
        {getSelectedIcon({
          mappedEndpoints: [agentsEndpoint],
          selectedValues: { endpoint: EModelEndpoint.agents, model: 'agent_1', modelSpec: '' },
          modelSpecs: [],
          endpointsConfig,
        })}
      </>,
    );

    const img = container.querySelector('img');
    expect(img).toHaveAttribute('src', '/images/broken-agent.png');
    expect(img).toHaveAttribute('alt', '');
    expect(img).toHaveClass('object-cover');

    fireEvent.error(img as HTMLImageElement);
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('svg')).not.toBeNull();

    const recoveredEndpoint: Endpoint = {
      ...agentsEndpoint,
      modelIcons: { agent_1: '/images/valid-agent.png' },
    };
    rerender(
      <>
        {getSelectedIcon({
          mappedEndpoints: [recoveredEndpoint],
          selectedValues: { endpoint: EModelEndpoint.agents, model: 'agent_1', modelSpec: '' },
          modelSpecs: [],
          endpointsConfig,
        })}
      </>,
    );
    expect(container.querySelector('img')).toHaveAttribute('src', '/images/valid-agent.png');
  });

  it('uses object-contain for a custom endpoint logo and falls back to its provider mark on failure', () => {
    const customConfig = {
      Gateway: {
        order: 1,
        providerId: ProviderId.openrouter,
        iconURL: 'https://cdn.example.com/404.png',
      },
    } as unknown as TEndpointsConfig;
    const gateway: Endpoint = {
      value: 'Gateway',
      label: 'Gateway',
      hasModels: true,
      icon: <span />,
    };

    render(
      <>
        {getSelectedIcon({
          mappedEndpoints: [gateway],
          selectedValues: { endpoint: 'Gateway', model: 'unknown-model', modelSpec: '' },
          modelSpecs: [],
          endpointsConfig: customConfig,
        })}
      </>,
    );

    const img = screen.getByRole('img', { name: 'Gateway Icon' });
    expect(img).toHaveClass('object-contain');
    fireEvent.error(img);
    expect(screen.getByRole('img', { name: 'OpenRouter' })).toBeInTheDocument();
  });
});
