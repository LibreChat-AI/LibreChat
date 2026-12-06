import '@testing-library/jest-dom';
import { ProviderId } from 'librechat-data-provider';
import { render, screen } from '@testing-library/react';
import { ProviderAvatar } from './Avatar';

describe('ProviderAvatar', () => {
  it('varies the OpenAI background by model generation', () => {
    const { container: four } = render(
      <ProviderAvatar provider={ProviderId.openai} model="gpt-4o" />,
    );
    const { container: five } = render(
      <ProviderAvatar provider={ProviderId.openai} model="gpt-5.6" />,
    );
    expect(four.firstChild).toHaveStyle({ background: 'var(--provider-openai-gpt4, #AB68FF)' });
    expect(five.firstChild).toHaveStyle({
      background: 'var(--provider-openai-reasoning, #000000)',
    });
  });

  it('labels the tile with the provider name', () => {
    render(<ProviderAvatar provider={ProviderId.bedrock} />);
    expect(screen.getByTitle('AWS Bedrock')).toBeInTheDocument();
  });

  it('exposes the provider name once, so the tile does not double label its art', () => {
    render(<ProviderAvatar provider={ProviderId.bedrock} />);
    expect(screen.getAllByRole('img', { name: 'AWS Bedrock' })).toHaveLength(1);
  });
});
