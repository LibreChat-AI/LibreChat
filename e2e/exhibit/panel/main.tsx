import '~/polyfills/regeneratorRuntime';
import { useCallback, useEffect, useState } from 'react';
import { createStore, Provider } from 'jotai';
import { RecoilRoot } from 'recoil';
import {
  Input,
  Label,
  Button,
  Toaster,
  OGDialog,
  SecretInput,
  ToastProvider,
  OGDialogTitle,
  OGDialogContent,
} from '@librechat/client';
import { createRoot } from 'react-dom/client';
import { MessageContext } from '@librechat/chat/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ArtifactAddress } from '~/components/Exhibit/Viewer';
import type { Slots } from '~/components/Exhibit/embed/slots';
import type { Source } from './states.mts';
import {
  draftAtom,
  draftArgsAtom,
  followExhibitAtom,
  settleExhibitAtom,
} from '~/components/Exhibit/state';
import ArtifactPanel from '~/components/Exhibit/Panel';
import Viewer from '~/components/Exhibit/Viewer';
import { Dialog, DialogPanel, DialogTitle } from '@headlessui/react';
import LiveAnnouncer from '~/a11y/LiveAnnouncer';
import Draft from '~/components/Exhibit/Draft';
import { initializeI18n } from '~/locales/i18n';
import { ArtifactPreview } from '~/components/Artifacts/ArtifactPreview';
import { MCPAppsPolicyProvider } from '~/Providers/MCPAppsPolicyContext';
import UIResourceRenderer from '~/components/MCPUIResource/Renderer';
import { CustomVisual } from '~/components/Visual';
import { BUNDLER, FOCUSING, opened, states } from './states.mts';
import { written } from './written.mts';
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

/** These pages show no others. */
const slots: Slots = { open: async () => ({ isShown: false }) };

function Panel({ item, name, onClose }: { item: Case; name: string; onClose: () => void }) {
  const { first, then } = states[name] ?? { first: 'now', then: 'now' };
  const [address, setAddress] = useState(() => answer(item, first));
  const renew = useCallback(async () => {
    await new Promise((resolve) => setTimeout(resolve, 300));
    const next = answer(item, then);
    setAddress(next);
    return next.status === 'ready' ? next.url : undefined;
  }, [item, then]);
  return (
    <Viewer
      version={1}
      kind={item.kind}
      title={item.title}
      artifactId={item.id}
      slots={slots}
      address={address}
      onRenew={renew}
      onFindings={() => {}}
      onClose={onClose}
    />
  );
}

/** Any other artifact of the server can be opened by its name as well. */
const shelved = (name: string): (typeof opened)[string] =>
  opened[name] ?? { label: name, id: name, version: 1 };
const isShelved = (name: string) => name in opened || name.startsWith('shelved-');

function Versioned({ name, onClose }: { name: string; onClose: () => void }) {
  const { id, version: first, isChanging } = shelved(name);
  useEffect(() => {
    if (isChanging) {
      store.set(followExhibitAtom, { callId: name, args: '{}', artifactId: id }, false);
      return () => store.set(settleExhibitAtom, name);
    }
  }, [id, name, isChanging]);
  const [version, setVersion] = useState(first);
  const [asked, setAsked] = useState('');
  return (
    <div className="flex h-full flex-col">
      <ArtifactPanel
        kind="html"
        artifactId={id}
        version={version}
        title="Garden shop report"
        onShow={setVersion}
        onClose={onClose}
        canMark={query.has('mark')}
        canNote={query.has('notes')}
        onAsk={query.has('mark') ? (text) => setAsked(text) : undefined}
      />
      {asked && (
        <pre data-testid="asked" className="p-3 text-sm whitespace-pre-wrap">
          {asked}
        </pre>
      )}
    </div>
  );
}

const quoted = { 'App.tsx': 'export default () => null;' };
const bundler = { bundlerURL: BUNDLER };

/** An artifact that is written into a message. The test decides what its frame shows. */
function Quoted() {
  return (
    <ArtifactPreview
      files={quoted}
      fileKey="App.tsx"
      sharedProps={{}}
      template="react-ts"
      startupConfig={bundler}
    />
  );
}

const policy = { mcpApps: { enabled: true, legacyHtmlEnabled: true } };
const resource = { resourceId: 'view', uri: 'ui://view', mimeType: 'text/html', text: FOCUSING };

/** The interactive view of a tool, in a paragraph of a message. */
function Viewed() {
  return (
    <MCPAppsPolicyProvider startupConfig={policy} ready userId="user">
      <p>
        <UIResourceRenderer resource={resource} />
      </p>
    </MCPAppsPolicyProvider>
  );
}

const message = { messageId: 'reply', conversationId: 'chat', isExpanded: false };

const noSize = () => {};

/** A message with visuals that a model has drawn. The test writes them into the address. */
function Drawn() {
  const [pages] = useState<string[]>(() => JSON.parse(decodeURIComponent(location.hash.slice(1))));
  return (
    <main className="bg-surface-primary text-text-primary min-h-dvh p-4">
      <MessageContext.Provider value={message}>
        <div className="message-render">
          {pages.map((html, index) => (
            <CustomVisual
              key={index}
              html={html}
              title="Drawing"
              size={html.length}
              onSize={noSize}
              describe={(hidden) => <p className={hidden ? 'sr-only' : ''}>What it shows.</p>}
            />
          ))}
        </div>
      </MessageContext.Provider>
      <Input aria-label="Message" />
    </main>
  );
}

const store = createStore();
/** What a model writes in 50 ms. `?at=` stops after that many characters. */
const PACE = 60;

/** An artifact that a call is writing, replayed from its arguments. */
function Written({ name, onClose }: { name: string; onClose: () => void }) {
  useEffect(() => {
    const args = JSON.stringify(written[name].args);
    const end = Number(query.get('at') ?? args.length);
    let length = Math.min(end, Number(query.get('from') ?? 0));
    const write = () => {
      length = Math.min(end, length + PACE);
      store.set(draftArgsAtom, args.slice(0, length));
    };
    write();
    store.set(draftAtom, name);
    const timer = setInterval(write, 50);
    return () => clearInterval(timer);
  }, [name]);
  return <Draft onClose={onClose} />;
}

/** What a person can type into beside an artifact. */
function Fields({ onDone }: { onDone: () => void }) {
  const [key, setKey] = useState('');
  return (
    <div className="flex flex-col gap-2">
      <Label htmlFor="key">Key</Label>
      <SecretInput id="key" value={key} onChange={({ target }) => setKey(target.value)} showCopy />
      <Label htmlFor="password">Password</Label>
      <Input id="password" type="password" />
      <Button onClick={onDone}>Done</Button>
    </div>
  );
}

/** The same, below the artifact in the list or in a dialog over it: LibreChat uses two kinds. */
function Settings() {
  const [place, setPlace] = useState<'list' | 'dialog' | 'headless' | null>(null);
  const close = () => setPlace(null);
  return (
    <>
      <Button onClick={() => setPlace('list')}>Settings</Button>
      <Button onClick={() => setPlace('dialog')}>Settings in a dialog</Button>
      <Button onClick={() => setPlace('headless')}>Settings in the other dialog</Button>
      {place === 'list' && <Fields onDone={close} />}
      <OGDialog open={place === 'dialog'} onOpenChange={close}>
        <OGDialogContent aria-describedby={undefined}>
          <OGDialogTitle>Settings</OGDialogTitle>
          <Label htmlFor="name">Name</Label>
          <Input id="name" />
          <Fields onDone={close} />
        </OGDialogContent>
      </OGDialog>
      <Dialog open={place === 'headless'} onClose={close} className="relative z-50">
        <DialogPanel className="bg-surface-primary fixed inset-x-0 top-10 mx-auto w-96 p-4">
          <DialogTitle>Settings</DialogTitle>
          <Label htmlFor="name">Name</Label>
          <Input id="name" />
          <Fields onDone={close} />
        </DialogPanel>
      </Dialog>
    </>
  );
}

function App({ cases }: { cases: Case[] }) {
  const [name, setName] = useState(query.get('state'));
  const [isDark, setDark] = useState(query.get('theme') === 'dark');
  document.documentElement.classList.toggle('dark', isDark);
  const [last, setLast] = useState<string | null>(null);
  const close = () => {
    setLast(name);
    setName(null);
  };
  const item = cases.find(({ id }) => id === (states[name ?? '']?.id ?? name));
  return (
    <div className="bg-surface-canvas text-text-primary flex h-dvh">
      <nav className="flex w-64 shrink-0 flex-col items-start gap-1 overflow-y-auto p-4 text-sm">
        {name === null && last && (
          <button type="button" onClick={() => setName(last)}>
            Back
          </button>
        )}
        {Object.entries({ ...written, ...states, ...opened }).map(([key, { label }]) => (
          <button
            key={key}
            type="button"
            onClick={() => setName(key)}
            className="hover:bg-surface-hover w-full rounded-md px-2 py-1 text-start"
          >
            {label}
          </button>
        ))}
        {query.has('settings') && <Settings />}
        <button
          type="button"
          onClick={() => setDark(!isDark)}
          className="border-border-medium mt-4 rounded-md border px-2 py-1"
        >
          {isDark ? 'Light' : 'Dark'}
        </button>
      </nav>
      {name === 'quoted' && (
        <div className="min-w-0 flex-1">
          <Quoted />
        </div>
      )}
      {name === 'viewed' && (
        <div className="min-w-0 flex-1">
          <Viewed />
        </div>
      )}
      {name && (item || isShelved(name) || written[name]) && (
        <div className="border-border-light min-w-0 flex-1 border-s">
          {written[name] && <Written key={name} name={name} onClose={close} />}
          {isShelved(name) && <Versioned key={name} name={name} onClose={close} />}
          {item && !isShelved(name) && <Panel key={name} item={item} name={name} onClose={close} />}
        </div>
      )}
    </div>
  );
}

const root = document.getElementById('root');
if (root) {
  await initializeI18n();
  document.documentElement.classList.toggle('dark', query.get('theme') === 'dark');
  const cases: Case[] = await (await fetch('/cases')).json();
  createRoot(root).render(
    <RecoilRoot>
      <QueryClientProvider client={new QueryClient()}>
        <Provider store={store}>
          <ToastProvider>
            <LiveAnnouncer>{query.has('drawn') ? <Drawn /> : <App cases={cases} />}</LiveAnnouncer>
            <Toaster />
          </ToastProvider>
        </Provider>
      </QueryClientProvider>
    </RecoilRoot>,
  );
}
