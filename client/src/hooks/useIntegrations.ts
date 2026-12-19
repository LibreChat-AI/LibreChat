import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { IntegrationOAuthEventTypes } from 'librechat-data-provider';
import {
  useGmailAuth,
  useSheetsAuth,
  useYouTubeAuth,
  useGmailDisconnect,
  useSheetsDisconnect,
  useYouTubeDisconnect,
} from '~/data-provider/Integrations/mutations';
import {
  useGmailIntegrations,
  useSheetsIntegrations,
  useYouTubeIntegrations,
  integrationKeys,
} from '~/data-provider/Integrations/queries';
import useLocalize from './useLocalize';

export interface IntegrationDetails {
  id: string;
  metadata?: {
    spreadsheetName?: string;
    worksheetName?: string;
    userEmail?: string;
    channelTitle?: string;
    channelId?: string;
  };
}

const isTokenExpiredError = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  'code' in error &&
  (error as { code?: string }).code === 'TOKEN_EXPIRED';

/**
 * Only the app's own OAuth callback page may report a connection. The Vite dev server serves the
 * app on a different port from the API, so a dev build also accepts the same host.
 */
const isTrustedMessageOrigin = (origin: string): boolean => {
  if (origin === window.location.origin) {
    return true;
  }
  if (!import.meta.env.DEV) {
    return false;
  }
  try {
    return new URL(origin).hostname === window.location.hostname;
  } catch {
    return false;
  }
};

/**
 * Connection state and handlers for the Gmail, Sheets and YouTube integrations. With `enabled`
 * false it fetches nothing and attaches no window listeners, so a page holding more than one
 * composer opens one OAuth listener and one set of dialogs.
 */
export const useIntegrations = (enabled: boolean) => {
  const [connectedSources, setConnectedSources] = useState<
    Record<string, IntegrationDetails | null>
  >({});
  const [showSpreadsheetSelector, setShowSpreadsheetSelector] = useState(false);
  const [pendingIntegrationId, setPendingIntegrationId] = useState<string | null>(null);
  const [gmailSuccessEmail, setGmailSuccessEmail] = useState<string | null>(null);
  const [youtubeSuccessInfo, setYouTubeSuccessInfo] = useState<{
    email: string | null;
    channelTitle?: string | null;
  } | null>(null);
  const localize = useLocalize();
  const queryClient = useQueryClient();
  const gmailQuery = useGmailIntegrations({ enabled });
  const sheetsQuery = useSheetsIntegrations({ enabled });
  const youtubeQuery = useYouTubeIntegrations({ enabled });
  const gmailAuth = useGmailAuth();
  const sheetsAuth = useSheetsAuth();
  const youtubeAuth = useYouTubeAuth();
  const gmailDisconnect = useGmailDisconnect();
  const sheetsDisconnect = useSheetsDisconnect();
  const youtubeDisconnect = useYouTubeDisconnect();

  /** Latest-value refs so the handlers can stay referentially stable. Depending on
   *  `connectedSources` or the mutation objects here would recreate them on every render;
   *  the effect below lists one as a dependency, and the returned object is carried whole
   *  into the badge row context, whose value must not change per keystroke. */
  const connectedSourcesRef = useRef(connectedSources);
  const pendingIntegrationIdRef = useRef(pendingIntegrationId);
  const authRef = useRef({ gmailAuth, sheetsAuth, youtubeAuth });
  const disconnectRef = useRef({ gmailDisconnect, sheetsDisconnect, youtubeDisconnect });
  useEffect(() => {
    connectedSourcesRef.current = connectedSources;
    pendingIntegrationIdRef.current = pendingIntegrationId;
    authRef.current = { gmailAuth, sheetsAuth, youtubeAuth };
    disconnectRef.current = { gmailDisconnect, sheetsDisconnect, youtubeDisconnect };
  });

  // Handle auto-disconnection when token expires (Gmail, Sheets, and YouTube)
  const handleTokenExpiredAndDisconnect = useCallback(
    async (sourceId: string, integrationId?: string) => {
      try {
        const idToDisconnect = integrationId || connectedSourcesRef.current[sourceId]?.id;

        if (!idToDisconnect) {
          // Just clear from UI if no ID available
          setConnectedSources((prev) => ({ ...prev, [sourceId]: null }));
          return;
        }

        // Auto-disconnect on the server (Gmail, Sheets, and YouTube)
        if (sourceId === 'gmail') {
          await disconnectRef.current.gmailDisconnect.mutateAsync(idToDisconnect);
        } else if (sourceId === 'google-sheets') {
          await disconnectRef.current.sheetsDisconnect.mutateAsync(idToDisconnect);
        } else if (sourceId === 'youtube') {
          await disconnectRef.current.youtubeDisconnect.mutateAsync(idToDisconnect);
        }

        // Clear from UI
        setConnectedSources((prev) => ({ ...prev, [sourceId]: null }));
      } catch (err) {
        console.error(`Failed to auto-disconnect ${sourceId}:`, err);
        // Still clear from UI even if disconnect fails
        setConnectedSources((prev) => ({ ...prev, [sourceId]: null }));
      }
    },
    [],
  );

  useEffect(() => {
    const gmailIntegration = gmailQuery.data?.integrations?.[0];
    const sheetsIntegration = sheetsQuery.data?.integrations?.[0];
    const youtubeIntegration = youtubeQuery.data?.integrations?.[0];

    setConnectedSources({
      gmail: gmailIntegration
        ? {
            id: gmailIntegration.id,
            metadata: {
              userEmail: gmailIntegration.userEmail || gmailIntegration.name,
            },
          }
        : null,
      'google-sheets':
        sheetsIntegration && sheetsIntegration.spreadsheetName && sheetsIntegration.worksheetName
          ? {
              id: sheetsIntegration.id,
              metadata: {
                userEmail: sheetsIntegration.userEmail,
                spreadsheetName: sheetsIntegration.spreadsheetName,
                worksheetName: sheetsIntegration.worksheetName,
              },
            }
          : null,
      youtube: youtubeIntegration
        ? {
            id: youtubeIntegration.id,
            metadata: {
              userEmail: youtubeIntegration.userEmail,
              channelTitle: youtubeIntegration.channelTitle,
              channelId: youtubeIntegration.channelId,
            },
          }
        : null,
    });
  }, [gmailQuery.data, sheetsQuery.data, youtubeQuery.data]);

  // Handle errors from queries (including TOKEN_EXPIRED) - Gmail, Sheets, and YouTube
  useEffect(() => {
    if (isTokenExpiredError(gmailQuery.error)) {
      handleTokenExpiredAndDisconnect('gmail');
    }
    if (isTokenExpiredError(sheetsQuery.error)) {
      handleTokenExpiredAndDisconnect('google-sheets');
    }
    if (isTokenExpiredError(youtubeQuery.error)) {
      handleTokenExpiredAndDisconnect('youtube');
    }
  }, [gmailQuery.error, sheetsQuery.error, youtubeQuery.error, handleTokenExpiredAndDisconnect]);

  useEffect(() => {
    if (!enabled) {
      return;
    }
    const handleMessage = (event: MessageEvent) => {
      /* A sandboxed frame posts the origin "null", which never matches. */
      if (!isTrustedMessageOrigin(event.origin)) {
        return;
      }

      if (event.data?.type === IntegrationOAuthEventTypes.GMAIL_OAUTH_SUCCESS) {
        setConnectedSources((prev) => ({
          ...prev,
          gmail: {
            id: event.data.integrationId,
            metadata: {
              userEmail: event.data.userEmail,
            },
          },
        }));
        setGmailSuccessEmail(event.data.userEmail);
        queryClient.invalidateQueries({ queryKey: integrationKeys.gmailList() });
      } else if (event.data?.type === IntegrationOAuthEventTypes.SHEETS_OAUTH_SUCCESS) {
        setPendingIntegrationId(event.data.integrationId);
        setShowSpreadsheetSelector(true);
        queryClient.invalidateQueries({ queryKey: integrationKeys.sheetsList() });
      } else if (event.data?.type === IntegrationOAuthEventTypes.YOUTUBE_OAUTH_SUCCESS) {
        setConnectedSources((prev) => ({
          ...prev,
          youtube: {
            id: event.data.integrationId,
            metadata: {
              userEmail: event.data.userEmail,
              channelTitle: event.data.channelTitle,
              channelId: event.data.channelId,
            },
          },
        }));
        setYouTubeSuccessInfo({
          email: event.data.userEmail,
          channelTitle: event.data.channelTitle,
        });
        queryClient.invalidateQueries({ queryKey: integrationKeys.youtubeList() });
      }
    };

    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [enabled, queryClient]);

  // Listen for token expiration events and remove expired integrations
  useEffect(() => {
    if (!enabled) {
      return;
    }
    const handleTokenExpired = (event: Event) => {
      const customEvent = event as CustomEvent;
      const { code, sourceId } = customEvent.detail || {};

      if (code === 'TOKEN_EXPIRED') {
        // Clear the specific expired integration from UI (Gmail, Sheets, YouTube)
        setConnectedSources((prev) => {
          if (
            sourceId &&
            (sourceId === 'gmail' || sourceId === 'google-sheets' || sourceId === 'youtube')
          ) {
            return {
              ...prev,
              [sourceId]: null, // Clear the expired integration
            };
          }
          return prev;
        });
      }
    };

    window.addEventListener('googleIntegrationExpired', handleTokenExpired);
    return () => window.removeEventListener('googleIntegrationExpired', handleTokenExpired);
  }, [enabled]);

  const handleGmailConnect = useCallback(async () => {
    if (connectedSourcesRef.current['gmail']) {
      return;
    }

    try {
      const response = (await authRef.current.gmailAuth.mutateAsync()) as any;
      const { authUrl } = response || {};
      const width = 600;
      const height = 700;
      const left = window.screenX + (window.outerWidth - width) / 2;
      const top = window.screenY + (window.outerHeight - height) / 2;
      if (authUrl) {
        window.open(
          authUrl,
          'Gmail Authorization',
          `width=${width},height=${height},left=${left},top=${top},scrollbars=yes,resizable=yes`,
        );
      }
    } catch (err: any) {
      if (err?.code === 'TOKEN_EXPIRED') {
        handleTokenExpiredAndDisconnect('gmail');
      } else {
        console.error('Failed to initiate Gmail connection:', err);
      }
    }
  }, [handleTokenExpiredAndDisconnect]);

  const handleGoogleSheetsConnect = useCallback(async () => {
    if (connectedSourcesRef.current['google-sheets']) {
      return;
    }

    try {
      const response = (await authRef.current.sheetsAuth.mutateAsync()) as any;
      const { authUrl } = response || {};
      const width = 600;
      const height = 700;
      const left = window.screenX + (window.outerWidth - width) / 2;
      const top = window.screenY + (window.outerHeight - height) / 2;
      if (authUrl) {
        window.open(
          authUrl,
          'Google Sheets Authorization',
          `width=${width},height=${height},left=${left},top=${top},scrollbars=yes,resizable=yes`,
        );
      }
    } catch (err: any) {
      if (err?.code === 'TOKEN_EXPIRED') {
        handleTokenExpiredAndDisconnect('google-sheets');
      } else {
        console.error('Failed to initiate Google Sheets connection:', err);
      }
    }
  }, [handleTokenExpiredAndDisconnect]);

  const handleYouTubeConnect = useCallback(async () => {
    if (connectedSourcesRef.current['youtube']) {
      return;
    }

    try {
      const response = (await authRef.current.youtubeAuth.mutateAsync()) as any;
      const { authUrl } = response || {};
      const width = 600;
      const height = 700;
      const left = window.screenX + (window.outerWidth - width) / 2;
      const top = window.screenY + (window.outerHeight - height) / 2;
      if (authUrl) {
        window.open(
          authUrl,
          'YouTube Authorization',
          `width=${width},height=${height},left=${left},top=${top},scrollbars=yes,resizable=yes`,
        );
      }
    } catch (err: any) {
      if (err?.code === 'TOKEN_EXPIRED') {
        handleTokenExpiredAndDisconnect('youtube');
      } else {
        console.error('Failed to initiate YouTube connection:', err);
      }
    }
  }, [handleTokenExpiredAndDisconnect]);

  const handleDisconnect = useCallback(
    async (sourceId: string, integration: IntegrationDetails) => {
      if (!window.confirm(localize('com_ui_integration_disconnect_confirm'))) {
        return;
      }

      try {
        if (sourceId === 'gmail') {
          await disconnectRef.current.gmailDisconnect.mutateAsync(integration.id);
          setConnectedSources((prev) => ({ ...prev, [sourceId]: null }));
        } else if (sourceId === 'google-sheets') {
          await disconnectRef.current.sheetsDisconnect.mutateAsync(integration.id);
          setConnectedSources((prev) => ({ ...prev, [sourceId]: null }));
        } else if (sourceId === 'youtube') {
          await disconnectRef.current.youtubeDisconnect.mutateAsync(integration.id);
          setConnectedSources((prev) => ({ ...prev, [sourceId]: null }));
        }
      } catch (err: any) {
        if (err?.code === 'TOKEN_EXPIRED') {
          // Auto-disconnect on token expiration for all sources
          if (sourceId === 'gmail' || sourceId === 'google-sheets' || sourceId === 'youtube') {
            handleTokenExpiredAndDisconnect(sourceId, integration.id);
          }
        } else {
          console.error('Failed to disconnect:', err);
          alert(localize('com_ui_integration_disconnect_failed'));
        }
      }
    },
    [handleTokenExpiredAndDisconnect, localize],
  );

  const handleSourceClick = useCallback(
    (id: string) => {
      if (id === 'gmail') {
        handleGmailConnect();
      } else if (id === 'google-sheets') {
        handleGoogleSheetsConnect();
      } else if (id === 'youtube') {
        handleYouTubeConnect();
      }
    },
    [handleGmailConnect, handleGoogleSheetsConnect, handleYouTubeConnect],
  );

  const handleSelectorComplete = useCallback(async () => {
    if (!pendingIntegrationIdRef.current) return;

    try {
      // Selection saved by component; refresh list via invalidation
      await queryClient.invalidateQueries({ queryKey: integrationKeys.sheetsList() });
      setShowSpreadsheetSelector(false);
      setPendingIntegrationId(null);
    } catch (err: any) {
      console.error('Error refreshing connections:', err);
    }
  }, [queryClient]);

  const handleSelectorCancel = useCallback(async () => {
    const integrationId = pendingIntegrationIdRef.current;
    if (!integrationId) {
      setShowSpreadsheetSelector(false);
      return;
    }

    try {
      await disconnectRef.current.sheetsDisconnect.mutateAsync(integrationId);
    } catch (err) {
      console.error('Failed to delete integration:', err);
    }

    setShowSpreadsheetSelector(false);
    setPendingIntegrationId(null);
  }, []);

  const handleGmailSuccessClose = useCallback(() => {
    setGmailSuccessEmail(null);
  }, []);

  const handleYouTubeSuccessClose = useCallback(() => {
    setYouTubeSuccessInfo(null);
  }, []);

  return useMemo(
    () => ({
      connectedSources,
      showSpreadsheetSelector,
      pendingIntegrationId,
      gmailSuccessEmail,
      youtubeSuccessInfo,
      handleDisconnect,
      handleSourceClick,
      handleSelectorComplete,
      handleSelectorCancel,
      handleGmailSuccessClose,
      handleYouTubeSuccessClose,
    }),
    [
      connectedSources,
      showSpreadsheetSelector,
      pendingIntegrationId,
      gmailSuccessEmail,
      youtubeSuccessInfo,
      handleDisconnect,
      handleSourceClick,
      handleSelectorComplete,
      handleSelectorCancel,
      handleGmailSuccessClose,
      handleYouTubeSuccessClose,
    ],
  );
};
