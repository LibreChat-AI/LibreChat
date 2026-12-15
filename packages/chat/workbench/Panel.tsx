import { ChatPanel } from '@librechat/chat/host';
import { useEffect, useRef, useState } from 'react';
import type { View } from './view.mts';
import { fernleafTheme } from '../src/__fixtures__/theme';
import { ReplayServer } from './replay/server';
import { listen } from './replay/wire';
import { catalog } from './scenarios';
import { slots } from './slots';
import { drive } from './drive';
import { live } from './live';

const replayHeaders = () => ({ Authorization: 'Bearer replay' });

/** Why a panel could not reach its scenario, where a person and the measure command both see it. */
function Failure({ error }: { error: Error }) {
  return (
    <p role="alert" data-bench-failure="">
      {error.message}
    </p>
  );
}

/** The stock panel on one scenario, with the host's renderers, in the box its parent sizes. */
export function Panel({ scenario, mode, theme, speed, backend }: Omit<View, 'bar'>) {
  const root = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<Error>();
  const [origin] = useState(() =>
    listen(
      scenario,
      new ReplayServer(
        catalog[scenario],
        speed,
        (phase) => window.bench.enter(phase),
        () => window.bench.finish(),
      ),
    ),
  );
  const replayed = backend === 'replay';
  useEffect(() => {
    if (!replayed || !root.current) return;
    const stop = new AbortController();
    const { send, joinAt } = catalog[scenario];
    drive(root.current, catalog[scenario], stop.signal).then(
      () => {
        if (!send && joinAt == null) window.bench.finish();
      },
      (reason: Error) => {
        if (!stop.signal.aborted) setError(reason);
      },
    );
    return () => stop.abort();
  }, [replayed, scenario]);
  return (
    <div ref={root} style={{ height: '100%' }}>
      {error && <Failure error={error} />}
      <ChatPanel
        baseUrl={replayed ? origin : live.baseUrl}
        headers={replayed ? replayHeaders : live.headers}
        sessionKey={backend}
        mode={mode}
        theme={theme === 'reference' ? fernleafTheme : undefined}
        slots={slots}
      />
    </div>
  );
}
