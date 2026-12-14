import { fireEvent, render } from '@testing-library/react';
import Icon, { appImage, serverImage } from './Icon';

const guild = {
  installationId: 'install',
  applicationId: '123456789012345678',
  guildId: '223456789012345671',
  revision: 'revision',
  name: 'Night Owls',
  state: 'active' as const,
};
const app = {
  applicationId: '123456789012345678',
  revision: 'revision',
  botUserId: '323456789012345678',
  publicKey: 'ab'.repeat(32),
  name: 'Support bot',
};

describe('Discord icon', () => {
  it('shows a server icon when the server has one and initials when it does not', () => {
    const hash = 'ab'.repeat(16);
    const { container, rerender } = render(
      <Icon name={guild.name} src={serverImage({ ...guild, icon: hash })} />,
    );
    expect(container.querySelector('img')?.getAttribute('src')).toBe(
      `https://cdn.discordapp.com/icons/${guild.guildId}/${hash}.webp?size=64`,
    );
    rerender(<Icon name={guild.name} src={serverImage(guild)} />);
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).toBe('NO');
  });

  it('shows the app icon, else the bot avatar, else initials', () => {
    const icon = 'cd'.repeat(16);
    const avatar = 'ef'.repeat(16);
    expect(appImage({ ...app, icon, avatar })).toBe(
      `https://cdn.discordapp.com/app-icons/${app.applicationId}/${icon}.webp?size=64`,
    );
    expect(appImage({ ...app, avatar })).toBe(
      `https://cdn.discordapp.com/avatars/${app.botUserId}/${avatar}.webp?size=64`,
    );
    const { container } = render(<Icon name={app.name} src={appImage(app)} />);
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).toBe('SB');
  });

  it('falls back to initials when the image fails to load', () => {
    const { container } = render(
      <Icon name="night owls" src={serverImage({ ...guild, icon: 'ab'.repeat(16) })} />,
    );
    fireEvent.error(container.querySelector('img') as HTMLImageElement);
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).toBe('NO');
  });
});
