import { StrictMode, useState } from 'react';
import { createStore, Provider, useAtomValue } from 'jotai';
import { createRoot } from 'react-dom/client';
import { createInstance } from 'i18next';
import { styled } from 'styled-components';
import { I18nextProvider } from 'react-i18next';
import { Markdown, LazyImportProvider } from '@librechat/chat/markdown';
import en from '@librechat/chat/locales/en.json';
import fr from '@librechat/chat/locales/fr.json';
import languages from '@librechat/chat/locales/index.json';
import {
  DropdownPopup,
  MenuButton,
  PortalProvider,
  ThemeProvider,
  toastState,
  useLocalize,
  useTheme,
  useToast,
} from '@librechat/chat/host';

import type { MarkdownProps, LazyImport } from '@librechat/chat/markdown';
import { cycle } from './transport';
import '@librechat/chat/standalone.css';

const i18n = createInstance();
void i18n.init({
  initAsync: false,
  lng: 'fr',
  fallbackLng: 'en',
  resources: { en: { translation: en }, fr: { translation: fr } },
});
if (!languages.includes('fr')) throw new Error('Missing locale index entry');

const Host = styled.main`
  color: rgb(123, 45, 67);
  font-family: Georgia, serif;
`;
const store = createStore();

let loads = 0;
const lazy: LazyImport = (load) => {
  document.querySelector('#lazy')!.textContent = String(++loads);
  return load();
};
const initial: MarkdownProps = { content: '**Plain assistant reply**', isLatestMessage: false };

function Controls() {
  const localize = useLocalize();
  const hostToast = useAtomValue(toastState);
  const { toast } = useToast();
  const { resolvedMode, setTheme } = useTheme();
  const [content, setContent] = useState(initial.content);
  const [status, setStatus] = useState('');
  const [menu, setMenu] = useState(false);
  return (
    <>
      <button onClick={() => store.set(toastState, { ...hostToast, open: !hostToast.open })}>
        Toggle shared atom
      </button>
      <output id="store">{`${hostToast.open}:${toast.open}`}</output>
      <p data-testid="locale">{localize('com_ui_copy_code')}</p>
      <button onClick={() => setTheme(resolvedMode === 'light' ? 'dark' : 'light')}>
        Toggle theme
      </button>
      <button onClick={() => setContent((text) => text + '\n\n```js\nconst answer = 42;\n```')}>
        Add code
      </button>
      <button onClick={() => setContent((text) => text + '\n\n$x^2$')}>Add math</button>
      <button
        onClick={() => void cycle().then(setStatus, (error: Error) => setStatus(error.message))}
      >
        Run protocol
      </button>
      <output id="protocol">{status}</output>
      <DropdownPopup
        menuId="fixture-menu"
        isOpen={menu}
        setIsOpen={setMenu}
        portal
        trigger={<MenuButton>Portal menu</MenuButton>}
        items={[{ label: 'Portal item', onClick: () => undefined }]}
      />
      <div className="markdown prose">
        <Markdown {...initial} content={content} />
      </div>
      <div data-testid="inside-utility" className="hidden">
        Scoped utility
      </div>
    </>
  );
}

function App() {
  const [mounted, setMounted] = useState(false);
  const [target, setTarget] = useState<HTMLDivElement | null>(null);
  const [portal, setPortal] = useState<HTMLDivElement | null>(null);
  return (
    <>
      <Host data-testid="host">
        <div className="prose katex hidden" data-testid="outside-utility">
          Host content
        </div>
        <button onClick={() => setMounted(!mounted)}>
          {mounted ? 'Unmount chat' : 'Mount chat'}
        </button>
        <output id="lazy">0</output>
      </Host>
      <div
        ref={setTarget}
        data-testid="scope"
        className="librechat bg-surface-primary font-sans"
        data-theme="original"
      >
        <div ref={setPortal} id="portal" />
        {mounted && (
          <Provider store={store}>
            <I18nextProvider i18n={i18n}>
              <ThemeProvider initialTheme="light" target={target}>
                <PortalProvider container={portal}>
                  <LazyImportProvider value={lazy}>
                    <Controls />
                  </LazyImportProvider>
                </PortalProvider>
              </ThemeProvider>
            </I18nextProvider>
          </Provider>
        )}
      </div>
    </>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
