import { createChatBackend } from '@librechat/chat';
import { StrictMode, useState } from 'react';
import { atom, createStore, Provider, useAtomValue } from 'jotai';
import { createRoot } from 'react-dom/client';
import { styled } from 'styled-components';
import { ContentParts, extendPartRenderers } from '@librechat/chat/components';
import { Markdown, LazyImportProvider } from '@librechat/chat/markdown';
import en from '@librechat/chat/locales/en.json';
import fr from '@librechat/chat/locales/fr.json';
import languages from '@librechat/chat/locales/index.json';
import {
  DropdownPopup,
  MenuButton,
  ChatHistory,
  ChatPanel,
  ChatRoot,
  ChatTranscript,
  useLocalize,
  useTheme,
} from '@librechat/chat/host';

import type { ChatPanelProps, ThemeDefinition } from '@librechat/chat/host';
import type { MarkdownProps, LazyImport } from '@librechat/chat/markdown';
import type { ReactElement } from 'react';
import { fernleafTheme } from './theme';
import { QueryTabs } from './query';
import { Parity } from './parity';
import { Embed } from './embed';
import { cycle } from './transport';
import '@librechat/chat/standalone.css';

if (!languages.includes('fr') || !fr.com_ui_copy_code || !en.com_ui_copy_code)
  throw new Error('Missing locale index entry');

const Host = styled.main`
  color: rgb(123, 45, 67);
  font-family: Georgia, serif;
`;
const store = createStore();
const hostAtom = atom(false);

let loads = 0;
const lazy: LazyImport = (load) => {
  document.querySelector('#lazy')!.textContent = String(++loads);
  return load();
};
const initial: MarkdownProps = { content: '**Plain assistant reply**', isLatestMessage: false };

function Controls() {
  const localize = useLocalize();
  const { resolvedMode, setTheme } = useTheme();
  const [content, setContent] = useState(initial.content);
  const [status, setStatus] = useState('');
  const [reply, setReply] = useState<Awaited<ReturnType<typeof cycle>>>();
  const [menu, setMenu] = useState(false);
  return (
    <>
      <p data-testid="locale">{localize('com_ui_copy_code')}</p>
      <button onClick={() => setTheme(resolvedMode === 'light' ? 'dark' : 'light')}>
        Toggle theme
      </button>
      <button onClick={() => setContent((text) => text + '\n\n```js\nconst answer = 42;\n```')}>
        Add code
      </button>
      <button onClick={() => setContent((text) => text + '\n\n$x^2$')}>Add math</button>
      <button
        onClick={() =>
          void cycle().then(
            (reply) => {
              setReply(reply);
              setStatus('started, streamed, resumed, aborted');
            },
            (error: Error) => setStatus(error.message),
          )
        }
      >
        Run protocol
      </button>
      <output id="protocol">{status}</output>
      {reply && (
        <ContentParts
          {...reply}
          content={reply.content}
          isCreatedByUser={false}
          showThinking={false}
          isLast
          isSubmitting={false}
        />
      )}
      <DropdownPopup
        menuId="fixture-menu"
        isOpen={menu}
        setIsOpen={setMenu}
        portal
        trigger={<MenuButton>Portal menu</MenuButton>}
        items={[{ label: 'Portal item', onClick: () => undefined }]}
      />
      <div className="markdown prose">
        <code data-testid="theme-font" className="font-mono">
          Theme font sample
        </code>
        <Markdown {...initial} content={content} />
      </div>
      <div data-testid="inside-utility" className="hidden">
        Scoped utility
      </div>
    </>
  );
}

const scenario = new URLSearchParams(location.search).get('theme');
const pages: Partial<Record<string, () => ReactElement>> = { gallery: Gallery, embed: Embed };
const Page = pages[scenario ?? ''] ?? App;
const backend = scenario
  ? createChatBackend({
      baseUrl: `${location.origin}/deployment/${scenario === 'inline' ? 'inline/' : ''}`,
      extendPayload: scenario === 'parity' ? () => ({ fixtureContext: 'external' }) : undefined,
      headers: () => ({ Authorization: 'Bearer fixture-token', 'X-Tenant': 'fixture-tenant' }),
    })
  : undefined;
/** The panel's slots: an App card, and a body of the host's own inside one tool's stock card. */
const panelSlots: ChatPanelProps['slots'] = {
  renderApp: ({ resource }) => <section aria-label="Host card">{resource.name}</section>,
  renderers: extendPartRenderers({
    toolInfo: {
      lookup_records: ({ args, output }) => (
        <section aria-label="Host tool body">{`Query ${args} · Results ${output ?? ''}`}</section>
      ),
    },
  }),
};

const override: ThemeDefinition | undefined =
  scenario === 'override'
    ? {
        version: 1,
        name: 'override',
        modes: { light: { colors: { 'rgb-surface-primary': '47 58 69' } } },
      }
    : undefined;

function SessionHistory() {
  const [session, setSession] = useState('first');
  const [account] = useState(() => ({ session }));
  const [backend] = useState(() =>
    createChatBackend({
      baseUrl: `${location.origin}/deployment`,
      headers: () => ({ Authorization: `Bearer fixture-${account.session}` }),
    }),
  );
  return (
    <>
      <button
        type="button"
        onClick={() => {
          account.session = account.session === 'first' ? 'second' : 'first';
          setSession(account.session);
        }}
      >
        Switch account
      </button>
      <ChatHistory backend={backend} sessionKey={session} onSelect={() => undefined} />
    </>
  );
}

/**
 * The panel on a stored conversation, as a host page lays it out: a sized box in the page's own
 * type and color. `?mode=` picks light or dark and `?brand=fernleaf` passes the reference theme.
 */
/** The gallery host draws its own Query and Results tabs inside the stock card of its query tool. */
const gallerySlots: ChatPanelProps['slots'] = {
  renderers: extendPartRenderers({ toolInfo: { run_select_query: QueryTabs } }),
};

function Gallery() {
  const params = new URLSearchParams(location.search);
  return (
    <Host data-testid="host">
      <p data-testid="host-text">Host page text</p>
      <div data-testid="gallery-frame" style={{ height: 820, width: 960 }}>
        <ChatPanel
          baseUrl={`${location.origin}/deployment/gallery`}
          sessionKey="fixture-gallery"
          headers={() => ({ Authorization: 'Bearer fixture-token', 'X-Tenant': 'fixture-tenant' })}
          mode={params.get('mode') === 'dark' ? 'dark' : 'light'}
          theme={params.get('brand') === 'fernleaf' ? fernleafTheme : undefined}
          slots={gallerySlots}
        />
      </div>
    </Host>
  );
}

/** What a `ChatRoot` scenario draws inside the scope. */
function Scenario(): ReactElement {
  if (scenario === 'session') return <SessionHistory />;
  if (scenario === 'parity' && backend) return <Parity backend={backend} />;
  if (scenario !== 'transcript' || !backend) return <Controls />;
  return (
    <ChatTranscript backend={backend} sessionKey="fixture-session" conversationId="fixture-parity">
      {({ messages }) =>
        messages.map((message, index) => (
          <ContentParts
            key={message.messageId}
            messageId={message.messageId}
            conversationId={message.conversationId}
            content={message.content}
            attachments={message.attachments}
            isCreatedByUser={message.isCreatedByUser}
            showThinking={false}
            isLast={index === messages.length - 1}
            isSubmitting={false}
          />
        ))
      }
    </ChatTranscript>
  );
}

function App() {
  const [mounted, setMounted] = useState(false);
  const [replaceBackend, setReplaceBackend] = useState(false);
  const flag = useAtomValue(hostAtom);
  return (
    <>
      <Host data-testid="host">
        <div className="prose katex hidden" data-testid="outside-utility">
          Host content
        </div>
        <button onClick={() => setMounted(!mounted)}>
          {mounted ? 'Unmount chat' : 'Mount chat'}
        </button>
        {scenario === 'parity' && (
          <button type="button" onClick={() => setReplaceBackend((replace) => !replace)}>
            Replace preview backend
          </button>
        )}
        <output id="lazy">0</output>
        <button onClick={() => store.set(hostAtom, !flag)}>Toggle host atom</button>
        <output id="store">{String(flag)}</output>
      </Host>
      {mounted && scenario === 'panel' && (
        <ChatPanel
          baseUrl={`${new URLSearchParams(location.search).has('crossOrigin') ? 'https://backend.example' : location.origin}/deployment`}
          sessionKey="fixture-session"
          headers={() => ({ Authorization: 'Bearer fixture-token', 'X-Tenant': 'fixture-tenant' })}
          extendPayload={() => ({
            fixtureContext: 'external',
            fixtureHoldTool: true,
            fixturePause: new URLSearchParams(location.search).get('pause'),
          })}
          slots={panelSlots}
        />
      )}
      {mounted && scenario !== 'panel' && (
        <ChatRoot
          backend={replaceBackend && backend ? { ...backend } : backend}
          theme={override}
          sessionKey="fixture-session"
        >
          <LazyImportProvider value={lazy}>
            <Scenario />
          </LazyImportProvider>
        </ChatRoot>
      )}
    </>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Provider store={store}>
      <Page />
    </Provider>
  </StrictMode>,
);
