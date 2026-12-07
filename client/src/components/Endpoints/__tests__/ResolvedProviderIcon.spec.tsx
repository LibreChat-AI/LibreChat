import React from 'react';
import '@testing-library/jest-dom';
import { ProviderId } from 'librechat-data-provider';
import { render, screen, fireEvent } from '@testing-library/react';
import { ResolvedProviderIcon } from '../ResolvedProviderIcon';

describe('ResolvedProviderIcon', () => {
  it('renders custom imageURL with object-contain shrink-0 and falls back to fallbackProvider on error', () => {
    const { rerender } = render(
      <ResolvedProviderIcon
        provider={null}
        fallbackProvider={ProviderId.openrouter}
        imageURL="https://cdn.example.com/gateway-404.png"
        alt="Gateway Icon"
        size={20}
      />,
    );

    const img = screen.getByRole('img', { name: 'Gateway Icon' });
    expect(img).toHaveClass('shrink-0', 'object-contain');

    fireEvent.error(img);
    expect(screen.getByRole('img', { name: 'OpenRouter' })).toBeInTheDocument();

    rerender(
      <ResolvedProviderIcon
        provider={null}
        fallbackProvider={ProviderId.openrouter}
        imageURL="https://cdn.example.com/gateway-ok.png"
        alt="Gateway Icon"
        size={20}
      />,
    );
    expect(screen.getByRole('img', { name: 'Gateway Icon' })).toHaveAttribute(
      'src',
      'https://cdn.example.com/gateway-ok.png',
    );
  });

  it('rejects invalid URI schemes without rendering an img element', () => {
    const { container } = render(
      <ResolvedProviderIcon
        provider={null}
        fallbackProvider={ProviderId.openai}
        imageURL="javascript:alert(1)"
      />,
    );

    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByRole('img', { name: 'OpenAI' })).toBeInTheDocument();
  });
});
