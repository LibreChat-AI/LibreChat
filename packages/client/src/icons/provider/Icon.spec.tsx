import '@testing-library/jest-dom';
import { ProviderId } from 'librechat-data-provider';
import { render, screen } from '@testing-library/react';
import { ProviderIcon } from './Icon';

describe('ProviderIcon', () => {
  it('renders component art with an accessible label', () => {
    render(<ProviderIcon provider={ProviderId.openai} />);
    expect(screen.getByRole('img', { name: 'OpenAI' })).toBeInTheDocument();
  });

  it('renders brand marks as inline art that follows the theme', () => {
    const { container } = render(<ProviderIcon provider={ProviderId.groq} />);
    expect(screen.getByRole('img', { name: 'Groq' })).toHaveClass('text-text-primary');
    expect(container.querySelector('svg')).toHaveAttribute('fill', 'currentColor');
  });

  it('gives monochrome art a theme token so it follows light and dark', () => {
    const { container } = render(<ProviderIcon provider={ProviderId.xai} />);
    expect(container.firstChild).toHaveClass('text-text-primary');
  });

  it('keeps Scaleway in its official brand colors instead of theme gray', () => {
    const { container } = render(<ProviderIcon provider={ProviderId.scaleway} />);
    const icon = screen.getByRole('img', { name: 'Scaleway' });
    expect(icon).not.toHaveClass('text-text-primary');
    const path = container.querySelector('svg path');
    expect(path).toHaveAttribute('fill', '#521094');
    expect(path).toHaveClass('fill-[#521094]', 'dark:fill-[#ffffff]');
  });

  it('does not shrink Cohere art with landing-only padding', () => {
    const { container } = render(<ProviderIcon provider={ProviderId.cohere} />);
    expect(container.firstChild).not.toHaveClass('p-2');
  });

  it('applies the model refinement, so Gemini and Gemma keep distinct labels', () => {
    render(<ProviderIcon provider={ProviderId.google} model="gemini-2.5-pro" />);
    expect(screen.getByRole('img', { name: 'Gemini' })).toBeInTheDocument();
    render(<ProviderIcon provider={ProviderId.google} model="gemma-3-27b" />);
    expect(screen.getByRole('img', { name: 'Gemma' })).toBeInTheDocument();
  });

  it('falls back to the generic mark for an unknown provider', () => {
    render(<ProviderIcon provider={null} />);
    expect(screen.getByRole('img', { name: 'Custom' })).toBeInTheDocument();
  });
  it('lets the sized span, not a caller size class, govern nested component art', () => {
    const { container } = render(
      <ProviderIcon provider={ProviderId.openai} size={27} className="h-2/3 w-2/3" />,
    );

    const svg = container.querySelector('svg');
    expect(svg).toHaveClass('h-full', 'w-full');
    expect(svg).not.toHaveClass('h-2/3', 'w-2/3');
  });

  it('still forwards a caller color onto nested component art', () => {
    const { container } = render(
      <ProviderIcon provider={ProviderId.anthropic} className="[color:inherit]" />,
    );

    expect(container.querySelector('svg')).toHaveClass('[color:inherit]');
  });
});
