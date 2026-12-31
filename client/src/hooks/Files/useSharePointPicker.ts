import { useRef, useState, useEffect, useCallback } from 'react';
import { useRecoilState } from 'recoil';
import { useTheme } from '@librechat/client';
import { getClientLimit } from 'librechat-data-provider';
import type { SPPickerConfig } from '~/components/SidePanel/Agents/config';
import type { SharePointFile } from '~/data-provider/Files/sharepoint';
import useSharePointEnabled from './useSharePointEnabled';
import { useGetStartupConfig } from '~/data-provider';
import useSharePointToken from './useSharePointToken';
import { useLocalize } from '~/hooks';
import store from '~/store';

function getPickerOrigin(base: string) {
  try {
    return new URL(base).origin;
  } catch {
    return undefined;
  }
}

/** `loading` until the picker reports its page loaded; `forbidden` when token exchange is
 * refused (HTTP 403); `error` when it cannot open for another reason; `retrying` while a retry
 * runs behind the error. */
export type SharePointPickerStatus = 'loading' | 'ready' | 'error' | 'forbidden' | 'retrying';

interface UseSharePointPickerProps {
  containerNode: HTMLDivElement | null;
  onFilesSelected?: (files: SharePointFile[]) => void;
  onClose?: () => void;
  disabled?: boolean;
  maxSelectionCount?: number;
}

interface UseSharePointPickerReturn {
  openSharePointPicker: () => void;
  closeSharePointPicker: () => void;
  /** Opens the picker again after an error. */
  retry: () => void;
  status: SharePointPickerStatus;
  cleanup: () => void;
  isTokenLoading: boolean;
}

export default function useSharePointPicker({
  containerNode,
  onFilesSelected,
  onClose,
  disabled = false,
  maxSelectionCount = 10,
}: UseSharePointPickerProps): UseSharePointPickerReturn {
  const [langcode] = useRecoilState(store.lang);
  const { resolvedMode } = useTheme();
  const localize = useLocalize();
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const portRef = useRef<MessagePort | null>(null);
  const activeEventListenerRef = useRef<((event: MessageEvent) => void) | null>(null);
  const activePortListenerRef = useRef<((event: MessageEvent) => void) | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(containerNode);
  containerRef.current = containerNode;
  const channelIdRef = useRef<string>('');
  /** Names the open waiting on a token, so a close or a newer open can call it off. */
  const requestRef = useRef(0);
  /** Turns an open that never finishes loading into an error the user can retry. */
  const timerRef = useRef<ReturnType<typeof setTimeout>>();
  const [status, setStatus] = useState<SharePointPickerStatus>('loading');

  const teardown = useCallback(() => {
    requestRef.current += 1;
    clearTimeout(timerRef.current);
    if (activeEventListenerRef.current) {
      window.removeEventListener('message', activeEventListenerRef.current);
      activeEventListenerRef.current = null;
    }
    if (portRef.current) {
      if (activePortListenerRef.current) {
        portRef.current.removeEventListener('message', activePortListenerRef.current);
        activePortListenerRef.current = null;
      }
      portRef.current.close();
      portRef.current = null;
    }
    if (containerRef.current) {
      containerRef.current.innerHTML = '';
    }
    iframeRef.current = null;
    channelIdRef.current = '';
  }, []);

  const { data: startupConfig } = useGetStartupConfig();
  const sharePointBaseUrl = startupConfig?.sharePointBaseUrl;
  const isAvailable = useSharePointEnabled() && !disabled;

  const { getToken, isLoading: isTokenLoading } = useSharePointToken({
    enabled: isAvailable,
  });

  const generateChannelId = useCallback(() => {
    return `sharepoint-picker-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
  }, []);

  const portMessageHandler = useCallback(
    async (message: MessageEvent) => {
      const port = portRef.current;
      if (!port) {
        console.error('No port available for communication');
        return;
      }

      try {
        switch (message.data.type) {
          case 'notification':
            if (message.data.data?.notification === 'page-loaded') {
              clearTimeout(timerRef.current);
              setStatus('ready');
            }
            break;

          case 'command': {
            // Always acknowledge the command first
            port.postMessage({
              type: 'acknowledge',
              id: message.data.id,
            });

            const command = message.data.data;

            switch (command.command) {
              case 'authenticate': {
                const { token, status: tokenStatus } = await getToken();
                if (port !== portRef.current) {
                  return;
                }
                if (token?.access_token) {
                  port.postMessage({
                    type: 'result',
                    id: message.data.id,
                    data: {
                      result: 'token',
                      token: token.access_token,
                    },
                  });
                } else {
                  console.error('No token available for authentication');
                  port.postMessage({
                    type: 'result',
                    id: message.data.id,
                    data: {
                      result: 'error',
                      error: {
                        code: 'noToken',
                        message: 'No authentication token available',
                      },
                    },
                  });
                  if (tokenStatus === 403) {
                    teardown();
                    setStatus('forbidden');
                  }
                }
                break;
              }

              case 'close':
                port.postMessage({
                  type: 'result',
                  id: message.data.id,
                  data: {
                    result: 'success',
                  },
                });
                onClose?.();
                break;

              case 'pick': {
                const items = command.items || command.files || [];

                if (items && items.length > 0) {
                  const selectedFiles: SharePointFile[] = items.map((item: any) => {
                    const file = item.driveItem ?? item;
                    return {
                      id: item.id || item.shareId || file.id,
                      name: item.name || file.name,
                      size: item.size ?? file.size,
                      webUrl: item.webUrl || file.webUrl,
                      driveId:
                        file.parentReference?.driveId ||
                        file.driveId ||
                        item.parentReference?.driveId ||
                        item.driveId,
                      itemId: file.id || item.id,
                    };
                  });

                  onFilesSelected?.(selectedFiles);
                }

                port.postMessage({
                  type: 'result',
                  id: message.data.id,
                  data: {
                    result: 'success',
                  },
                });
                break;
              }

              default:
                console.warn(`Unsupported command: ${command.command}`);
                port.postMessage({
                  type: 'result',
                  id: message.data.id,
                  data: {
                    result: 'error',
                    error: {
                      code: 'unsupportedCommand',
                      message: command.command,
                    },
                  },
                });
                break;
            }
            break;
          }

          default:
            break;
        }
      } catch (error) {
        console.error('Error processing port message:', error);
      }
    },
    [getToken, onFilesSelected, onClose, teardown],
  );

  // Initialization message handler - establishes MessagePort communication
  const initMessageHandler = useCallback(
    (event: MessageEvent) => {
      if (
        sharePointBaseUrl &&
        event.origin === getPickerOrigin(sharePointBaseUrl) &&
        event.source &&
        event.source === iframeRef.current?.contentWindow &&
        !portRef.current
      ) {
        const message = event.data;

        if (message?.type === 'initialize' && message.channelId === channelIdRef.current) {
          portRef.current = event.ports[0];

          if (portRef.current) {
            activePortListenerRef.current = portMessageHandler;
            portRef.current.addEventListener('message', portMessageHandler);
            portRef.current.start();

            // Send activate message to start the picker
            portRef.current.postMessage({
              type: 'activate',
            });
          } else {
            console.error('No MessagePort found in initialize event');
          }
        }
      }
    },
    [sharePointBaseUrl, portMessageHandler],
  );

  const openSharePointPicker = async () => {
    if (!containerNode) {
      console.error('No container ref provided for SharePoint picker');
      return;
    }

    const request = ++requestRef.current;
    clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      if (request === requestRef.current) {
        setStatus('error');
      }
    }, getClientLimit('sharepointPickerMs'));
    const { token, status: tokenStatus } = await getToken();
    if (request !== requestRef.current) {
      return;
    }

    if (!token?.access_token) {
      clearTimeout(timerRef.current);
      setStatus(tokenStatus === 403 ? 'forbidden' : 'error');
      return;
    }

    try {
      const channelId = generateChannelId();
      channelIdRef.current = channelId;

      const pickerOptions: SPPickerConfig = {
        sdk: '8.0',
        entry: {
          sharePoint: {},
        },
        messaging: {
          origin: window.location.origin,
          channelId: channelId,
        },
        authentication: {
          enabled: false, // Host app handles authentication
        },
        typesAndSources: {
          mode: 'files',
          pivots: {
            oneDrive: true,
            recent: true,
            shared: true,
            sharedLibraries: true,
            myOrganization: true,
            site: true,
          },
        },
        selection: {
          mode: 'multiple',
          /** Without this the picker drops the current selection every time the user
           * opens another folder or switches pivot, so a selection can only ever be
           * assembled from one location. */
          enablePersistence: true,
          maximumCount: maxSelectionCount,
        },
        title: localize('com_files_sharepoint_picker_title'),
        theme: resolvedMode === 'dark' ? 'dark' : 'default',
        commands: {
          upload: {
            enabled: false,
          },
          createFolder: {
            enabled: false,
          },
        },
        search: { enabled: true },
      };

      const iframe = document.createElement('iframe');
      iframe.style.width = '100%';
      iframe.style.height = '100%';
      iframe.style.border = 'none';
      iframe.title = localize('com_files_sharepoint_picker');
      iframe.classList.add('rr-block');
      iframe.setAttribute(
        'sandbox',
        'allow-same-origin allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox',
      );
      iframeRef.current = iframe;

      containerNode.innerHTML = '';
      containerNode.appendChild(iframe);

      activeEventListenerRef.current = initMessageHandler;
      window.addEventListener('message', initMessageHandler);

      iframe.src = 'about:blank';
      iframe.onload = () => {
        iframe.onload = null;
        const win = iframe.contentWindow;
        if (!win) return;

        const queryString = new URLSearchParams({
          filePicker: JSON.stringify(pickerOptions),
          locale: langcode || 'en-US',
        });

        const url = sharePointBaseUrl + `/_layouts/15/FilePicker.aspx?${queryString}`;

        const form = win.document.createElement('form');
        form.setAttribute('action', url);
        form.setAttribute('method', 'POST');
        form.classList.add('rr-block');

        const tokenInput = win.document.createElement('input');
        tokenInput.setAttribute('type', 'hidden');
        tokenInput.setAttribute('name', 'access_token');
        tokenInput.setAttribute('value', token.access_token);
        form.appendChild(tokenInput);

        win.document.body.appendChild(form);
        form.submit();
      };
    } catch (error) {
      console.error('SharePoint file picker error:', error);
      clearTimeout(timerRef.current);
      setStatus('error');
    }
  };
  const cleanup = useCallback(() => {
    teardown();
    setStatus('loading');
  }, [teardown]);

  /** The window and port listeners must not outlive the component, even if the owner never closes the picker. */
  const cleanupRef = useRef(cleanup);
  cleanupRef.current = cleanup;
  useEffect(
    () => () => {
      cleanupRef.current();
    },
    [],
  );

  /** Keyboard users land in the picker once it is shown; the frame is hidden until then. */
  useEffect(() => {
    if (status === 'ready') {
      iframeRef.current?.focus();
    }
  }, [status]);

  const handleDialogClose = useCallback(() => {
    cleanup();
  }, [cleanup]);

  const retry = () => {
    cleanup();
    setStatus('retrying');
    void openSharePointPicker();
  };

  return {
    openSharePointPicker: isAvailable ? openSharePointPicker : () => {},
    closeSharePointPicker: handleDialogClose,
    retry: isAvailable ? retry : () => {},
    status,
    cleanup,
    isTokenLoading,
  };
}
