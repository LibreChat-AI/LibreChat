import { fireEvent, render } from '@testing-library/react';
import ServerIcon from './ServerIcon';

const guildId = '223456789012345671';

describe('ServerIcon', () => {
  it('shows the Discord icon when the server has one and initials when it does not', () => {
    const { container, rerender } = render(
      <ServerIcon guildId={guildId} name="Night Owls" icon={'ab'.repeat(16)} />,
    );
    expect(container.querySelector('img')?.getAttribute('src')).toBe(
      `https://cdn.discordapp.com/icons/${guildId}/${'ab'.repeat(16)}.webp?size=64`,
    );
    rerender(<ServerIcon guildId={guildId} name="Night Owls" />);
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).toBe('NO');
  });

  it('falls back to initials when the icon fails to load', () => {
    const { container } = render(
      <ServerIcon guildId={guildId} name="night owls" icon={'ab'.repeat(16)} />,
    );
    fireEvent.error(container.querySelector('img') as HTMLImageElement);
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).toBe('NO');
  });
});
