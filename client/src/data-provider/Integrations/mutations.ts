import { dataService } from 'librechat-data-provider';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { integrationKeys } from './queries';

/* Gmail */
export const useGmailAuth = () => {
  return useMutation({
    mutationKey: [...integrationKeys.gmail(), 'auth'],
    mutationFn: () => dataService.gmailAuth(),
  });
};

export const useGmailDisconnect = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: [...integrationKeys.gmail(), 'disconnect'],
    mutationFn: (integrationId: string) => dataService.gmailDisconnect(integrationId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: integrationKeys.gmailList() });
    },
  });
};

export const useGmailQuery = () => {
  return useMutation({
    mutationKey: [...integrationKeys.gmail(), 'query'],
    mutationFn: (params: {
      integrationId: string;
      payload: { query: string; maxResults?: number; modelName?: string; endpoint?: string };
    }) => dataService.gmailQuery(params.integrationId, params.payload),
  });
};

/* Sheets */
export const useSheetsAuth = () => {
  return useMutation({
    mutationKey: [...integrationKeys.sheets(), 'auth'],
    mutationFn: () => dataService.sheetsAuth(),
  });
};

export const useSheetsDisconnect = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: [...integrationKeys.sheets(), 'disconnect'],
    mutationFn: (integrationId: string) => dataService.sheetsDisconnect(integrationId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: integrationKeys.sheetsList() });
    },
  });
};

export const useSheetsSelection = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: [...integrationKeys.sheets(), 'selection'],
    mutationFn: (params: {
      integrationId: string;
      payload: { spreadsheetId: string; spreadsheetName: string; worksheetName: string };
    }) => dataService.sheetsSelection(params.integrationId, params.payload),
    onSuccess: (_, variables) => {
      // Invalidate both list and metadata for the selected spreadsheet
      queryClient.invalidateQueries({ queryKey: integrationKeys.sheetsList() });
      if (variables?.payload?.spreadsheetId) {
        queryClient.invalidateQueries({
          queryKey: integrationKeys.sheetsMetadata(
            variables.integrationId,
            variables.payload.spreadsheetId,
          ),
        });
      }
    },
  });
};

export const useSheetsQuery = () => {
  return useMutation({
    mutationKey: [...integrationKeys.sheets(), 'query'],
    mutationFn: (params: {
      integrationId: string;
      payload: { query: string; modelName?: string; endpoint?: string };
    }) => dataService.sheetsQuery(params.integrationId, params.payload),
  });
};

/* YouTube */
export const useYouTubeAuth = () => {
  return useMutation({
    mutationKey: [...integrationKeys.youtube(), 'auth'],
    mutationFn: () => dataService.youtubeAuth(),
  });
};

export const useYouTubeDisconnect = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: [...integrationKeys.youtube(), 'disconnect'],
    mutationFn: (integrationId: string) => dataService.youtubeDisconnect(integrationId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: integrationKeys.youtubeList() });
    },
  });
};

export const useYouTubeQuery = () => {
  return useMutation({
    mutationKey: [...integrationKeys.youtube(), 'query'],
    mutationFn: (params: {
      integrationId: string;
      payload: { query: string; modelName?: string; endpoint?: string };
    }) => dataService.youtubeQuery(params.integrationId, params.payload),
  });
};
