import Providers from './links/Providers';
import { useAuthContext } from '~/hooks';

/** Remains revocable when the deployment disables new channel execution. */
export default function LinksSettings() {
  const { user } = useAuthContext();
  if (!user) return null;
  const principalKey = JSON.stringify([user.tenantId ?? '_', user.id]);
  return <Providers key={principalKey} principalKey={principalKey} />;
}
