import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import axios from 'axios';
import { useParams } from 'react-router-dom';
import { Maximize2, Minimize2 } from 'lucide-react';
import { dataService } from 'librechat-data-provider';
import { Button, PortalProvider, Spinner } from '@librechat/client';
import type { Follow } from '../follow';
import { usePublicArtifactQuery } from '~/data-provider/Exhibits';
import { useGetStartupConfig } from '~/data-provider';
import useLocalize from '~/hooks/useLocalize';
import Frame from '../Frame';

/** A visitor's page sends nothing back: what it found out about the artifact is for its people. */
const ignore = (): void => undefined;

/**
 * Keeps the page out of search engines and keeps its address, which is the secret of the link,
 * out of the requests it makes. The server says the same in its headers.
 */
function usePrivatePage(title: string): void {
  useEffect(() => {
    const tags = [
      Object.assign(document.createElement('meta'), {
        name: 'robots',
        content: 'noindex, nofollow',
      }),
      Object.assign(document.createElement('meta'), { name: 'referrer', content: 'no-referrer' }),
    ];
    const before = document.title;
    document.head.append(...tags);
    document.title = title;
    return () => {
      tags.forEach((tag) => tag.remove());
      document.title = before;
    };
  }, [title]);
}

function useFullScreen() {
  const box = useRef<HTMLDivElement>(null);
  const [isFull, setFull] = useState(false);
  useEffect(() => {
    const changed = () => setFull(document.fullscreenElement === box.current);
    document.addEventListener('fullscreenchange', changed);
    return () => document.removeEventListener('fullscreenchange', changed);
  }, []);
  const toggle = useCallback(async () => {
    const element = box.current;
    if (!element) {
      return;
    }
    try {
      if (document.fullscreenElement === element) {
        await document.exitFullscreen();
        return;
      }
      await element.requestFullscreen();
    } catch {
      /** The browser refused; the page stays as it is. */
    }
  }, []);
  return { box, isFull, toggle, isOffered: document.fullscreenEnabled === true };
}

/** One artifact for someone without an account, by its public link. Asks for no sign-in. */
export default function PublicPage() {
  const localize = useLocalize();
  const { linkId = '' } = useParams();
  const { data: config } = useGetStartupConfig();
  const shown = usePublicArtifactQuery(linkId);
  const { box, isFull, toggle, isOffered } = useFullScreen();
  const [layer, setLayer] = useState<HTMLDivElement | null>(null);
  usePrivatePage(localize('com_ui_exhibit_public_title'));

  const app = config?.appTitle || 'LibreChat';
  const { data, error, refetch } = shown;
  const renew = useCallback(async () => (await refetch()).data?.url, [refetch]);
  const slots = useMemo(
    () => ({ open: (ticket: string) => dataService.openPublicEmbed(linkId, ticket) }),
    [linkId],
  );
  /** The link that ended while its page was open. */
  const [ended, setEnded] = useState<string | null>(null);
  const follow = useMemo<Follow>(
    () => ({
      ask: (seen) => dataService.checkPublicArtifact(linkId, seen),
      onGone: () => setEnded(linkId),
      onReplaced: () => void refetch(),
    }),
    [linkId, refetch],
  );
  const isEnded = ended === linkId;

  if (shown.isLoading) {
    return (
      <main className="bg-surface-primary flex h-dvh items-center justify-center">
        <Spinner aria-label={localize('com_ui_loading')} />
      </main>
    );
  }

  if (!data || isEnded) {
    const isGone = isEnded || (axios.isAxiosError(error) && error.response?.status === 404);
    return (
      <main className="bg-surface-primary text-text-primary flex h-dvh flex-col items-center justify-center gap-4 p-6 text-center">
        {/* Said aloud when it replaces what somebody was looking at. */}
        <div role={isEnded ? 'alert' : undefined}>
          <h1 className="text-lg font-semibold">
            {localize(isGone ? 'com_ui_exhibit_public_gone' : 'com_ui_exhibit_public_failed')}
          </h1>
        </div>
        {!isGone && (
          <Button variant="outline" onClick={() => void refetch()}>
            {localize('com_ui_retry')}
          </Button>
        )}
      </main>
    );
  }

  return (
    <main className="bg-surface-primary text-text-primary flex h-dvh flex-col">
      <header className="border-border-light flex min-h-12 shrink-0 items-center gap-3 border-b px-3 py-2">
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-sm font-semibold">{data.title}</h1>
          <p className="text-text-secondary truncate text-xs">
            {localize('com_ui_exhibit_public_notice', { 0: app })}
          </p>
        </div>
        {isOffered && (
          <Button
            size="icon"
            variant="ghost"
            onClick={() => void toggle()}
            aria-label={localize(isFull ? 'com_ui_exit_full_screen' : 'com_ui_enter_full_screen')}
          >
            {isFull ? (
              <Minimize2 className="size-4" aria-hidden="true" />
            ) : (
              <Maximize2 className="size-4" aria-hidden="true" />
            )}
          </Button>
        )}
      </header>
      <div ref={box} className="bg-surface-primary flex min-h-0 flex-1 flex-col">
        {/* In full screen only this element is shown: the question before a link opens has to
            render inside it, not on the page behind. */}
        <PortalProvider container={layer}>
          <Frame
            title={data.title}
            url={data.url}
            expiresAt={Date.parse(data.expiresAt)}
            onRenew={renew}
            onFindings={ignore}
            slots={slots}
            follow={follow}
          />
        </PortalProvider>
        <div ref={setLayer} />
      </div>
    </main>
  );
}
