import { useEffect } from 'react';
import { ChatRoot } from '@librechat/chat/host';
import type { Scene } from './scenarios';
import type { View } from './view.mts';
import { catalog } from './scenarios';
import { themeOf } from './themes';
import { Panel } from './Panel';

/* Sized in `style`: the stylesheet holds only the classes the package itself uses. */
type StageProps = Omit<View, 'bar'>;

const enter = window.bench.enter.bind(window.bench);
const done = window.bench.finish.bind(window.bench);

/** A scene in the scope the package's parts need, scrolling in the box its parent sizes. */
function Frame({ scene, mode, theme, speed }: StageProps & { scene: Scene }) {
  const { draw: Draw, plays = false } = scene;
  useEffect(() => {
    if (!plays) done();
  }, [plays]);
  return (
    <ChatRoot mode={mode} theme={themeOf[theme]}>
      <div
        data-bench-scene=""
        className="text-text-primary"
        style={{ height: '100%', overflowY: 'auto', padding: 16 }}
      >
        <Draw speed={speed} enter={enter} done={done} />
      </div>
    </ChatRoot>
  );
}

/** Draws the scenario a view names. */
export function Stage(view: StageProps) {
  const scenario = catalog[view.scenario];
  if ('draw' in scenario) return <Frame {...view} scene={scenario} />;
  return <Panel {...view} chat={scenario} />;
}
