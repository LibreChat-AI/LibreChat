import { useCallback, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { ArtifactAddress } from '~/components/Exhibit/Viewer';
import type { Source } from './states.mts';
import Viewer from '~/components/Exhibit/Viewer';
import { initializeI18n } from '~/locales/i18n';
import { states } from './states.mts';
import '@librechat/client/style.css';
import '~/style.css';

interface Address {
  url: string;
  expiresAt: number;
}

interface Case {
  id: string;
  title: string;
  kind: 'html' | 'document' | 'diagram';
  address: Address;
  /** The same artifact, at an address that was signed three hours ago. */
  old: Address;
}

const query = new URLSearchParams(location.search);
const answer = (item: Case, source: Source): ArtifactAddress => {
  if (source === 'now') {
    return { status: 'ready', ...item.address };
  }
  if (source === 'old') {
    return { status: 'ready', ...item.old };
  }
  if (source === 'away') {
    const url = new URL('/exhibit/nothing-here/view', item.address.url).href;
    return { status: 'ready', url, expiresAt: item.address.expiresAt };
  }
  return { status: source };
};

function Panel({ item, name, onClose }: { item: Case; name: string; onClose: () => void }) {
  const { first, then } = states[name] ?? { first: 'now', then: 'now' };
  const [address, setAddress] = useState(() => answer(item, first));
  const renew = useCallback(async () => {
    await new Promise((resolve) => setTimeout(resolve, 300));
    setAddress(answer(item, then));
  }, [item, then]);
  return (
    <Viewer
      version={1}
      kind={item.kind}
      title={item.title}
      artifactId={item.id}
      address={address}
      onRenew={renew}
      onClose={onClose}
    />
  );
}

function App({ cases }: { cases: Case[] }) {
  const [name, setName] = useState(query.get('state'));
  const [isDark, setDark] = useState(query.get('theme') === 'dark');
  document.documentElement.classList.toggle('dark', isDark);
  const item = cases.find(({ id }) => id === (states[name ?? '']?.id ?? name));
  return (
    <div className="bg-surface-canvas text-text-primary flex h-dvh">
      <nav className="flex w-64 shrink-0 flex-col items-start gap-1 p-4 text-sm">
        {Object.entries(states).map(([key, { label }]) => (
          <button
            key={key}
            type="button"
            onClick={() => setName(key)}
            className="hover:bg-surface-hover w-full rounded-md px-2 py-1 text-start"
          >
            {label}
          </button>
        ))}
        <button
          type="button"
          onClick={() => setDark(!isDark)}
          className="border-border-medium mt-4 rounded-md border px-2 py-1"
        >
          {isDark ? 'Light' : 'Dark'}
        </button>
      </nav>
      {item && name && (
        <div className="border-border-light min-w-0 flex-1 border-s">
          <Panel key={name} item={item} name={name} onClose={() => setName(null)} />
        </div>
      )}
    </div>
  );
}

const root = document.getElementById('root');
if (root) {
  await initializeI18n();
  const cases: Case[] = await (await fetch('/cases')).json();
  createRoot(root).render(<App cases={cases} />);
}
