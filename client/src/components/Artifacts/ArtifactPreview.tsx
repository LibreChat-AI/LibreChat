import React, { memo, useEffect, useMemo, useRef } from 'react';
import isEqual from 'lodash/isEqual';
import {
  useSandpack,
  SandpackPreview,
  SandpackProvider,
} from '@codesandbox/sandpack-react/unstyled';
import type {
  SandpackState,
  SandpackProviderProps,
  SandpackPreviewRef,
} from '@codesandbox/sandpack-react/unstyled';
import type { Ref } from 'react';
import type { SandpackStartupConfig } from '~/utils/artifacts';
import type { ArtifactFiles } from '~/common';
import { sharedFiles, buildSandpackOptions } from '~/utils/artifacts';
import { Away, useAway } from '~/components/Away';

type PreviewClient = SandpackState['clients'][string];

/**
 * Sandpack hands changed files only to a client that has finished compiling, and drops the change
 * otherwise. A preview that opens just before a new version arrives would keep the old one, and
 * Refresh would load that same old one again. Each time a client finishes, this sends the current
 * files through Sandpack's own debounced update when they are not what it compiled.
 */
function PreviewSync() {
  const { sandpack, listen } = useSandpack();
  const sandpackRef = useRef(sandpack);
  sandpackRef.current = sandpack;
  const listenRef = useRef(listen);

  useEffect(() => {
    const started = new WeakSet<PreviewClient>();
    return listenRef.current((message) => {
      if (message.type !== 'done') {
        return;
      }
      const { clients, environment, files, updateFile } = sandpackRef.current;
      const isBehind = Object.values(clients).some((client) => {
        /* A static client keeps only its first files on `sandboxSetup`. Once started it is always
         * ready, so it misses nothing after that. */
        if (environment === 'static' && started.has(client)) {
          return false;
        }
        started.add(client);
        return !isEqual(client.sandboxSetup.files, files);
      });
      if (isBehind) {
        updateFile(files);
      }
    });
  }, []);

  return null;
}

export const ArtifactPreview = memo(function ({
  files,
  fileKey,
  template,
  sharedProps,
  previewRef,
  currentCode,
  startupConfig,
}: {
  files: ArtifactFiles;
  fileKey: string;
  template: SandpackProviderProps['template'];
  sharedProps: Partial<SandpackProviderProps>;
  previewRef?: Ref<SandpackPreviewRef>;
  currentCode?: string;
  startupConfig?: SandpackStartupConfig;
}) {
  const isAway = useAway();
  const currentFiles = useMemo(() => {
    if (Object.keys(files).length === 0) {
      return files;
    }
    const code = currentCode ?? '';
    if (!code) {
      return files;
    }
    return {
      ...files,
      [fileKey]: { code },
    };
  }, [currentCode, files, fileKey]);

  /* Sandpack reloads the preview for every new `files` object. A saved edit comes back as the
   * artifact's own content, which makes a new object of the text already on screen. */
  const filesRef = useRef(currentFiles);
  if (!isEqual(filesRef.current, currentFiles)) {
    filesRef.current = currentFiles;
  }
  const artifactFiles = filesRef.current;
  const sandpackFiles = useMemo(() => ({ ...artifactFiles, ...sharedFiles }), [artifactFiles]);

  const options: SandpackProviderProps['options'] = useMemo(
    () => buildSandpackOptions(template, startupConfig),
    [startupConfig, template],
  );

  if (Object.keys(artifactFiles).length === 0) {
    return null;
  }

  if (isAway) {
    return (
      <div className="flex h-full flex-col">
        <Away />
      </div>
    );
  }

  return (
    <SandpackProvider files={sandpackFiles} options={options} {...sharedProps} template={template}>
      <SandpackPreview
        showOpenInCodeSandbox={false}
        showRefreshButton={false}
        tabIndex={0}
        ref={previewRef}
      />
      <PreviewSync />
    </SandpackProvider>
  );
});
