import { useEffect, useRef, useState } from 'react';
import { EModelEndpoint } from 'librechat-data-provider';
import { ChatPanel, createChatController } from '@librechat/chat/host';
import type { Chat } from './scenarios';
import type { View } from './view.mts';
import { ReplayServer } from './replay/server';
import { listen } from './replay/wire';
import { Composed } from './Composed';
import { agent } from './replay/parts';
import { mentions } from './mentions';
import { themeOf } from './themes';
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

type PanelProps = Omit<View, 'bar'> & { chat: Chat };

/** A panel on one scenario, with the host's renderers, in the box its parent sizes. */
export function Panel({ chat, mode, theme, speed, backend, panel }: PanelProps) {
  const Shown = panel === 'composed' ? Composed : ChatPanel;
  const root = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<Error>();
  const [origin] = useState(() =>
    listen(
      `${chat.id}-${panel}`,
      new ReplayServer(
        chat,
        speed,
        (phase) => window.bench.enter(phase),
        () => window.bench.finish(),
      ),
    ),
  );
  const replayed = backend === 'replay';
  const [controller] = useState(() =>
    createChatController(
      replayed
        ? {
            conversationId: chat.messages.length > 0 ? chat.id : null,
            defaultTarget: { endpoint: EModelEndpoint.agents, agentId: agent.id },
          }
        : undefined,
    ),
  );
  useEffect(() => {
    if (!replayed || !root.current) return;
    const stop = new AbortController();
    drive(root.current, chat, stop.signal).then(
      () => {
        if (!chat.send && chat.joinAt == null) window.bench.finish();
      },
      (reason: Error) => {
        if (!stop.signal.aborted) setError(reason);
      },
    );
    return () => stop.abort();
  }, [replayed, chat]);
  return (
    <div ref={root} style={{ height: '100%' }}>
      {error && <Failure error={error} />}
      <Shown
        baseUrl={replayed ? origin : live.baseUrl}
        headers={replayed ? replayHeaders : live.headers}
        sessionKey={backend}
        chat={controller}
        mode={mode}
        theme={themeOf[theme]}
        slots={slots}
        mentions={mentions}
      />
    </div>
  );
}
