import { useAtom } from 'jotai';
import { DiscordSettings } from '~/components/Channels/Discord';
import { settingsTargetAtom } from '../Settings';

/** Settings owns its navigation target and hands Discord only whether to open server management. */
export default function DiscordEntry() {
  const [target, setTarget] = useAtom(settingsTargetAtom);
  return (
    <DiscordSettings
      autoOpen={target?.entry === 'discordApps'}
      onAutoOpened={() => setTarget(null)}
    />
  );
}
