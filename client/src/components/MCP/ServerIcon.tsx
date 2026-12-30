import { useState } from 'react';
import { Server } from 'lucide-react';
import { CustomIcon } from '@librechat/client';

export default function ServerIcon({ src }: { src?: string }) {
  const [failed, setFailed] = useState<string>();
  if (src && src !== failed) {
    return (
      <span className="bg-surface-fixed flex size-8 shrink-0 overflow-hidden rounded-lg">
        <CustomIcon src={src} className="size-full object-cover" onError={() => setFailed(src)} />
      </span>
    );
  }
  return (
    <span
      className="bg-series-6/15 text-series-6 flex size-8 shrink-0 items-center justify-center rounded-lg"
      aria-hidden="true"
    >
      <Server className="size-5" strokeWidth={1.75} />
    </span>
  );
}
