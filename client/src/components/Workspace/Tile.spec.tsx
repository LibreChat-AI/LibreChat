import '@testing-library/jest-dom';
import { Bot } from 'lucide-react';
import { render, screen, fireEvent } from '@testing-library/react';
import { Tile } from './Tile';

describe('Workspace Tile image fallback', () => {
  it('renders a decorative cover image and falls back to the icon on failure while preserving hit areas', () => {
    const onClick = jest.fn();
    const { rerender } = render(
      <Tile
        icon={Bot}
        image="/images/broken-agent.png"
        title="Research Agent"
        description="Finds primary sources"
        onClick={onClick}
      />,
    );

    const button = screen.getByRole('button', { name: /Research Agent/ });
    const img = button.querySelector('img');
    expect(img).toHaveAttribute('src', '/images/broken-agent.png');
    expect(img).toHaveAttribute('alt', '');
    expect(img).toHaveAttribute('aria-hidden', 'true');
    expect(img).toHaveClass('size-full', 'object-cover');

    // No hover-only title attribute on the tile heading
    expect(screen.getByText('Research Agent')).not.toHaveAttribute('title');

    fireEvent.error(img as HTMLImageElement);
    expect(button.querySelector('img')).toBeNull();
    expect(button.querySelector('svg')).not.toBeNull();

    // Button hit target remains clickable after fallback
    fireEvent.click(button);
    expect(onClick).toHaveBeenCalledTimes(1);

    // Recovers when image changes to a valid URL
    rerender(
      <Tile
        icon={Bot}
        image="/images/valid-agent.png"
        title="Research Agent"
        description="Finds primary sources"
        onClick={onClick}
      />,
    );
    expect(button.querySelector('img')).toHaveAttribute('src', '/images/valid-agent.png');
  });

  it('rejects empty, whitespace, and invalid-scheme image URLs without rendering an img element', () => {
    const { container, rerender } = render(
      <Tile icon={Bot} image="   " title="Blank Image Agent" onClick={jest.fn()} />,
    );
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('svg')).not.toBeNull();

    rerender(
      <Tile icon={Bot} image="javascript:alert(1)" title="Bad Scheme Agent" onClick={jest.fn()} />,
    );
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('svg')).not.toBeNull();
  });
});
