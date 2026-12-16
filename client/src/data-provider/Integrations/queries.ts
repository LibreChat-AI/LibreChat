import { useQuery } from '@tanstack/react-query';
import { dataService } from 'librechat-data-provider';

/* No polling for the three integration lists. They run from the always-mounted
 *  chat input, where a 30s refetchInterval with staleTime 0 fired three XHRs forever —
 *  even with zero integrations — and refetched on every focus and remount. Connection
 *  state is refreshed reactively via queryClient.invalidateQueries after OAuth success
 *  and token expiry, so a cached fetch with a sane staleTime is sufficient. */
const INTEGRATION_LIST_STALE_TIME = 5 * 60_000;

export const integrationKeys = {
  all: ['userIntegrations'] as const,
  gmail: () => [...integrationKeys.all, 'gmail'] as const,
  gmailList: () => [...integrationKeys.gmail(), 'list'] as const,
  gmailStatus: (id: string) => [...integrationKeys.gmail(), 'status', id] as const,
  sheets: () => [...integrationKeys.all, 'sheets'] as const,
  sheetsList: () => [...integrationKeys.sheets(), 'list'] as const,
  sheetsSpreadsheets: (integrationId: string) =>
    [...integrationKeys.sheets(), 'spreadsheets', integrationId] as const,
  sheetsMetadata: (integrationId: string, spreadsheetId: string) =>
    [...integrationKeys.sheets(), 'metadata', integrationId, spreadsheetId] as const,
  youtube: () => [...integrationKeys.all, 'youtube'] as const,
  youtubeList: () => [...integrationKeys.youtube(), 'list'] as const,
  youtubeStatus: (id: string) => [...integrationKeys.youtube(), 'status', id] as const,
};

/* Gmail */
export const useGmailIntegrations = (options?: { enabled?: boolean }) => {
  return useQuery({
    queryKey: integrationKeys.gmailList(),
    queryFn: () => dataService.gmailList(),
    // No polling — see INTEGRATION_LIST_STALE_TIME.
    staleTime: INTEGRATION_LIST_STALE_TIME,
    enabled: options?.enabled ?? true,
  });
};

export const useGmailStatus = (id: string, options?: { enabled?: boolean }) => {
  return useQuery({
    queryKey: integrationKeys.gmailStatus(id),
    queryFn: () => dataService.gmailStatus(id),
    staleTime: 30_000,
    enabled: (options?.enabled ?? true) && !!id,
  });
};

/* Sheets */
export const useSheetsIntegrations = (options?: { enabled?: boolean }) => {
  return useQuery({
    queryKey: integrationKeys.sheetsList(),
    queryFn: () => dataService.sheetsList(),
    // No polling — see INTEGRATION_LIST_STALE_TIME.
    staleTime: INTEGRATION_LIST_STALE_TIME,
    enabled: options?.enabled ?? true,
  });
};

export const useSheetsSpreadsheets = (integrationId: string, options?: { enabled?: boolean }) => {
  return useQuery({
    queryKey: integrationKeys.sheetsSpreadsheets(integrationId),
    queryFn: () => dataService.sheetsSpreadsheets(integrationId),
    staleTime: 60_000,
    enabled: (options?.enabled ?? true) && !!integrationId,
  });
};

export const useSheetsMetadata = (
  integrationId: string,
  spreadsheetId: string,
  options?: { enabled?: boolean },
) => {
  return useQuery({
    queryKey: integrationKeys.sheetsMetadata(integrationId, spreadsheetId),
    queryFn: () => dataService.sheetsMetadata(integrationId, spreadsheetId),
    staleTime: 60_000,
    enabled: (options?.enabled ?? true) && !!integrationId && !!spreadsheetId,
  });
};

/* YouTube */
export const useYouTubeIntegrations = (options?: { enabled?: boolean }) => {
  return useQuery({
    queryKey: integrationKeys.youtubeList(),
    queryFn: () => dataService.youtubeList(),
    // No polling — see INTEGRATION_LIST_STALE_TIME.
    staleTime: INTEGRATION_LIST_STALE_TIME,
    enabled: options?.enabled ?? true,
  });
};

export const useYouTubeStatus = (id: string, options?: { enabled?: boolean }) => {
  return useQuery({
    queryKey: integrationKeys.youtubeStatus(id),
    queryFn: () => dataService.youtubeStatus(id),
    staleTime: 30_000,
    enabled: (options?.enabled ?? true) && !!id,
  });
};
