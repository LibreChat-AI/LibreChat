/** @jest-environment jsdom */
import { render, screen, fireEvent } from '@testing-library/react';
import { EModelEndpoint, ProviderId } from 'librechat-data-provider';
import type { TEndpointsConfig } from 'librechat-data-provider';
import type { MessagePartsUser } from '../../../react/host';
import { createMessagePartsHost } from '../../../__fixtures__/partsHost';
import { MessagePartsHostProvider } from '../../../react/host';
import { initEnglish } from '../../../__fixtures__/i18n';
import MessageEndpointIcon from '../MessageEndpointIcon';
import { URLIcon } from '../URLIcon';
import Icon from '../Icon';

beforeAll(initEnglish);

function renderAuthorIcon(user: MessagePartsUser | undefined, size = 28.8) {
  return render(
    <MessagePartsHostProvider host={createMessagePartsHost({ useUser: () => user })}>
      <Icon isCreatedByUser={true} size={size} />
    </MessagePartsHostProvider>,
  );
}

describe('Icon / UserAvatar', () => {
  it('applies square circular object-cover sizing and matching fallback geometry', () => {
    const { container, rerender } = renderAuthorIcon(
      { id: 'u-wide', name: 'Ada', avatar: 'https://example.com/wide-4000x200.png' },
      32,
    );

    const img = screen.getByRole('img', { name: 'Avatar' });
    expect(img).toHaveClass('h-full', 'w-full', 'rounded-full', 'object-cover');
    expect(container.firstElementChild).toHaveClass('shrink-0', 'overflow-hidden', 'rounded-full');
    expect(container.firstElementChild).toHaveStyle({ width: '2rem', height: '2rem' });

    fireEvent.error(img);
    const fallback = screen.getByRole('img', { name: 'Avatar' });
    expect(fallback.tagName).toBe('DIV');
    expect(fallback).toHaveClass('h-full', 'w-full', 'rounded-full');
    expect(fallback).not.toHaveClass('rounded-sm');

    // A second turn for the same user skips re-requesting the failed URL
    const { container: secondTurn } = renderAuthorIcon(
      { id: 'u-wide', name: 'Ada', avatar: 'https://example.com/wide-404-same' },
      32,
    );
    expect(secondTurn.querySelector('img')).not.toBeNull();
    fireEvent.error(secondTurn.querySelector('img') as HTMLImageElement);

    const { container: thirdTurn } = renderAuthorIcon(
      { id: 'u-wide', name: 'Ada', avatar: 'https://example.com/wide-404-same' },
      32,
    );
    expect(thirdTurn.querySelector('img')).toBeNull();

    // Updating user.avatar recovers immediately and evicts the old failed URL so retry works later
    rerender(
      <MessagePartsHostProvider
        host={createMessagePartsHost({
          useUser: () => ({ id: 'u-wide', name: 'Ada', avatar: 'https://example.com/valid.png' }),
        })}
      >
        <Icon isCreatedByUser={true} size={32} />
      </MessagePartsHostProvider>,
    );
    expect(screen.getAllByRole('img', { name: 'Avatar' })[0]).toHaveAttribute(
      'src',
      'https://example.com/valid.png',
    );
  });

  it('ignores stale async errors after user.avatar switches to a valid URL', () => {
    const { rerender } = renderAuthorIcon({
      id: 'u-stale',
      name: 'Grace',
      avatar: 'https://example.com/slow-broken.png',
    });
    const staleImg = screen.getByRole('img', { name: 'Avatar' });

    rerender(
      <MessagePartsHostProvider
        host={createMessagePartsHost({
          useUser: () => ({
            id: 'u-stale',
            name: 'Grace',
            avatar: 'https://example.com/fresh-valid.png',
          }),
        })}
      >
        <Icon isCreatedByUser={true} size={28.8} />
      </MessagePartsHostProvider>,
    );

    fireEvent.error(staleImg);
    expect(screen.getByRole('img', { name: 'Avatar' })).toHaveAttribute(
      'src',
      'https://example.com/fresh-valid.png',
    );
  });

  it('normalizes empty user.name so title falls back cleanly to username or localized user', () => {
    renderAuthorIcon({ id: 'u-empty-name', name: '   ', username: 'ada_handle', avatar: '' });
    expect(screen.getByTitle('ada_handle')).toBeInTheDocument();
  });
});

describe('MessageEndpointIcon fallbacks', () => {
  it('falls back to the agent Feather mark with accessible name on 404 and recovers on src change', () => {
    const { rerender } = render(
      <MessageEndpointIcon
        endpoint={EModelEndpoint.agents}
        iconURL="https://example.com/broken-agent.png"
        agentName="Research Agent"
        isCreatedByUser={false}
        size={28.8}
      />,
    );

    const img = screen.getByRole('img', { name: 'Research Agent' });
    expect(img).toHaveClass('object-cover');
    fireEvent.error(img);

    const fallback = screen.getByRole('img', { name: 'Research Agent' });
    expect(fallback.tagName).toBe('DIV');
    expect(fallback.querySelector('svg')).not.toBeNull();

    rerender(
      <MessageEndpointIcon
        endpoint={EModelEndpoint.agents}
        iconURL="https://example.com/valid-agent.png"
        agentName="Research Agent"
        isCreatedByUser={false}
        size={28.8}
      />,
    );
    expect(screen.getByRole('img', { name: 'Research Agent' })).toHaveAttribute(
      'src',
      'https://example.com/valid-agent.png',
    );
  });

  it('falls back to the real provider mark when a custom endpoint imageURL fails to load', () => {
    const endpointsConfig = {
      'My OpenRouter': {
        type: EModelEndpoint.custom,
        providerId: ProviderId.openrouter,
        iconURL: 'https://example.com/broken-logo.png',
        order: 0,
      },
    } as TEndpointsConfig;

    render(
      <MessageEndpointIcon
        endpoint="My OpenRouter"
        endpointsConfig={endpointsConfig}
        error={true}
        isCreatedByUser={false}
        size={30}
      />,
    );

    const img = screen.getByRole('img', { name: 'My OpenRouter Icon' });
    expect(img).toHaveClass('object-contain');
    fireEvent.error(img);

    expect(screen.getByRole('img', { name: 'OpenRouter' })).toBeInTheDocument();
    expect(screen.getByText('!')).toBeInTheDocument();
  });
});

describe('URLIcon recovery', () => {
  it('resets error state when iconURL changes to a valid image after a prior failure', () => {
    const { rerender } = render(
      <URLIcon
        iconURL="https://example.com/broken.png"
        altName="Spec"
        provider={ProviderId.openai}
      />,
    );

    fireEvent.error(screen.getByRole('img', { name: 'Spec' }));
    expect(screen.getByRole('img', { name: 'OpenAI' })).toBeInTheDocument();

    rerender(
      <URLIcon
        iconURL="https://example.com/valid.png"
        altName="Spec"
        provider={ProviderId.openai}
      />,
    );
    expect(screen.getByRole('img', { name: 'Spec' })).toHaveAttribute(
      'src',
      'https://example.com/valid.png',
    );
  });
});
