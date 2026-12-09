import { Feather } from 'lucide-react';
import { EModelEndpoint } from 'librechat-data-provider';

export function isEntityEndpoint(endpoint?: string | null): boolean {
  return endpoint === EModelEndpoint.agents;
}

export function EntityEndpointMark({
  endpoint,
  className = 'icon-md shrink-0',
}: {
  endpoint?: string | null;
  className?: string;
}) {
  if (endpoint === EModelEndpoint.agents) {
    return <Feather className={className} aria-hidden="true" />;
  }

  return null;
}
