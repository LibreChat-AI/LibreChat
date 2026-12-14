import { useRef, useEffect, useCallback } from 'react';
import { useRecoilState } from 'recoil';
import { useToastContext } from '@librechat/client';
import type { SPPickerConfig } from '~/components/SidePanel/Agents/config';
import { useLocalize, useAuthContext } from '~/hooks';
import { useGetStartupConfig } from '~/data-provider';
import useSharePointToken from './useSharePointToken';
import store from '~/store';

function getPickerOrigin(base: string) {
  try {
    return new URL(base).origin;
  } catch {
    return undefined;
  }
}

interface UseSharePointPickerProps {
  containerNode: HTMLDivElement | null;
  onFilesSelected?: (files: any[]) => void;
  onClose?: () => void;
  disabled?: boolean;
  maxSelectionCount?: number;
}

interface UseSharePointPickerReturn {
  openSharePointPicker: () => void;
  closeSharePointPicker: () => void;
  error: string | null;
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
  const { user } = useAuthContext();
  const { showToast } = useToastContext();
  const localize = useLocalize();
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const portRef = useRef<MessagePort | null>(null);
  const channelIdRef = useRef<string>('');
  /** Names the open waiting on a token, so a close or a newer open can call it off. */
  const requestRef = useRef(0);

  const { data: startupConfig } = useGetStartupConfig();

  const sharePointBaseUrl = startupConfig?.sharePointBaseUrl;
  const isEntraIdUser = user?.provider === 'openid';

  const {
    getToken,
    isLoading: isTokenLoading,
    error: tokenError,
  } = useSharePointToken({
    enabled: isEntraIdUser && !disabled && !!sharePointBaseUrl,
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
                const token = await getToken();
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
                  const selectedFiles = items.map((item: any) => {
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

                  if (onFilesSelected) {
                    onFilesSelected(selectedFiles);
                  }

                  showToast({
                    message: `Selected ${selectedFiles.length} file(s) from SharePoint`,
                    status: 'success',
                  });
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
    [getToken, onFilesSelected, showToast, onClose],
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
          // Get the MessagePort from the event
          portRef.current = event.ports[0];

          if (portRef.current) {
            // Set up the port message listener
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
    const token = await getToken();
    if (request !== requestRef.current) {
      return;
    }

    if (!token?.access_token) {
      showToast({
        message: 'Unable to access SharePoint. Please ensure you are logged in with Microsoft.',
        status: 'error',
      });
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
      iframe.style.background = '#F5F5F5';
      iframe.style.border = 'none';
      iframe.title = 'SharePoint File Picker';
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
      showToast({
        message: 'Failed to open SharePoint file picker.',
        status: 'error',
      });
    }
  };
  const activeEventListenerRef = useRef<((event: MessageEvent) => void) | null>(null);

  const cleanup = useCallback(() => {
    requestRef.current += 1;
    if (activeEventListenerRef.current) {
      window.removeEventListener('message', activeEventListenerRef.current);
      activeEventListenerRef.current = null;
    }
    if (portRef.current) {
      portRef.current.removeEventListener('message', portMessageHandler);
      portRef.current.close();
      portRef.current = null;
    }
    if (containerNode) {
      containerNode.innerHTML = '';
    }
    channelIdRef.current = '';
  }, [containerNode, portMessageHandler]);

  /** The window and port listeners must not outlive the component, even if the owner never closes the picker. */
  const cleanupRef = useRef(cleanup);
  cleanupRef.current = cleanup;
  useEffect(
    () => () => {
      cleanupRef.current();
    },
    [],
  );

  const handleDialogClose = useCallback(() => {
    cleanup();
  }, [cleanup]);

  /** A failed token request does not disable the picker: the next open asks for a token again. */
  const isAvailable =
    startupConfig?.sharePointFilePickerEnabled && isEntraIdUser && !disabled && !!sharePointBaseUrl;

  return {
    openSharePointPicker: isAvailable ? openSharePointPicker : () => {},
    closeSharePointPicker: handleDialogClose,
    error: tokenError ? 'Failed to authenticate with SharePoint' : null,
    cleanup,
    isTokenLoading,
  };
}
