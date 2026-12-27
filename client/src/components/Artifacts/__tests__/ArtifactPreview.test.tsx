import { webcrypto } from 'node:crypto';
import { SecretInput } from '@librechat/client';
import { act, render, screen, waitFor } from '@testing-library/react';
import type { SandpackPreviewRef } from '@codesandbox/sandpack-react/unstyled';
import { ArtifactPreview } from '../ArtifactPreview';
import LiveAnnouncer from '~/a11y/LiveAnnouncer';

/** Sandpack starts its client once the frame scrolls into view. */
class VisibleObserver {
  constructor(private readonly onChange: IntersectionObserverCallback) {}
  observe() {
    const entry = { isIntersecting: true } as IntersectionObserverEntry;
    this.onChange([entry], this as unknown as IntersectionObserver);
  }

  unobserve() {}
  disconnect() {}
}

/** Plays the bundler that Sandpack loads in the preview frame, and records what it compiles. */
function startBundler(frame: HTMLIFrameElement) {
  const compiled: string[] = [];
  let $id: number | undefined;
  const source = {
    location: { replace: () => {} },
    postMessage: (message: {
      type: string;
      id: number;
      modules: Record<string, { code: string }>;
    }) => {
      if (message.type === 'register-frame') {
        $id = message.id;
      }
      if (message.type === 'compile') {
        compiled.push(message.modules['/App.tsx'].code);
      }
    },
  };
  Object.defineProperty(frame, 'contentWindow', { value: source });
  const say = (type: string) =>
    act(() => {
      const data = { codesandbox: true, $id, type };
      window.dispatchEvent(Object.assign(new Event('message'), { source, data }));
    });
  return { compiled, say };
}

/** Longer than Sandpack waits before it offers changed files to its client. */
const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 400));

const preview = (code: string) => (
  <ArtifactPreview
    files={{ 'App.tsx': code }}
    fileKey="App.tsx"
    template="react-ts"
    sharedProps={{}}
    previewRef={{ current: undefined as unknown as SandpackPreviewRef }}
  />
);

describe('ArtifactPreview', () => {
  const { IntersectionObserver } = window;
  beforeAll(() => {
    Object.assign(window, { IntersectionObserver: VisibleObserver });
    /* Sandpack hashes the files into an id for its client, and jsdom has no `subtle`. */
    Object.defineProperty(window.crypto, 'subtle', { configurable: true, value: webcrypto.subtle });
  });
  afterAll(() => {
    Object.assign(window, { IntersectionObserver });
  });

  it('shows a version that arrived while the preview was starting, and reloads only for a change', async () => {
    const { rerender } = render(preview('version one'));
    const frame = screen.getByTitle<HTMLIFrameElement>('Sandpack Preview');
    const { compiled, say } = startBundler(frame);
    await waitFor(() => {
      say('initialized');
      expect(compiled).toEqual(['version one']);
    });

    rerender(preview('version two'));
    await act(() => pause());
    say('done');
    await waitFor(() => expect(compiled).toEqual(['version one', 'version two']));

    say('done');
    rerender(preview('version two'));
    await act(() => pause());
    expect(compiled).toEqual(['version one', 'version two']);
  });

  it('is closed from the focus in a field for a secret until that field is gone', async () => {
    const page = (hasField: boolean) => (
      <LiveAnnouncer>
        {preview('version one')}
        {hasField && <SecretInput aria-label="Key" />}
      </LiveAnnouncer>
    );
    const { rerender } = render(page(true));
    const frame = () => screen.queryByTitle('Sandpack Preview');
    startBundler(screen.getByTitle<HTMLIFrameElement>('Sandpack Preview'));

    act(() => screen.getByLabelText('Key').focus());
    expect(frame()).not.toBeInTheDocument();
    expect(screen.getByText('The artifact is closed for now')).toBeInTheDocument();

    rerender(page(false));
    /** In the same step in which the frame appears: Sandpack keeps the window it finds there. */
    const { compiled, say } = await waitFor(() =>
      startBundler(screen.getByTitle<HTMLIFrameElement>('Sandpack Preview')),
    );
    expect(screen.queryByText('The artifact is closed for now')).not.toBeInTheDocument();
    await waitFor(() => {
      say('initialized');
      expect(compiled).toEqual(['version one']);
    });
  });
});
