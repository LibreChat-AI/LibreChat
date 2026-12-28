import { useCallback, useSyncExternalStore } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  IMAGE_WATERMARK_COLORS,
  DEFAULT_IMAGE_WATERMARK_COLOR,
  DEFAULT_IMAGE_WATERMARK_OVERLAY_POSITION,
  DEFAULT_IMAGE_WATERMARK_SIZE,
  IMAGE_WATERMARK_ICON_ASPECT,
  IMAGE_WATERMARK_OVERLAY_POSITIONS,
  IMAGE_WATERMARK_SIZES,
  FileContext,
  QueryKeys,
  apiBaseUrl,
  imageGenTools,
  resolveWatermarkText,
  splitWatermarkLabel,
  toImageWatermarkOverlayPosition,
  toWatermarkPosition,
} from 'librechat-data-provider';
import type {
  ImageWatermarkColor,
  ImageWatermarkLabelLanguage,
  ImageWatermarkOverlayPosition,
  ImageWatermarkSize,
  TMessage,
  TPublicImageWatermarkConfig,
  TSavedImageWatermark,
} from 'librechat-data-provider';
import type { QueryClient } from '@tanstack/react-query';
import { useMessagePartsHost } from '../../react/host';

export type WatermarkState = {
  enabled: boolean;
  color?: ImageWatermarkColor;
  size?: ImageWatermarkSize;
  position?: ImageWatermarkOverlayPosition;
  language?: ImageWatermarkLabelLanguage;
};

export type ResolvedWatermarkOptions = {
  color: ImageWatermarkColor;
  size: ImageWatermarkSize;
  position: ImageWatermarkOverlayPosition;
  language: ImageWatermarkLabelLanguage;
};

export type WatermarkCornerInsets = {
  top?: number;
  right?: number;
  bottom?: number;
  left?: number;
};

export type WatermarkSegment = { kind: 'text'; value: string } | { kind: 'icon' };

export function splitWatermarkText(label: string): WatermarkSegment[] {
  const { text, iconAtEnd, hasIcon } = splitWatermarkLabel(label);
  if (!text) {
    return [{ kind: 'icon' }];
  }
  if (!hasIcon) {
    return [{ kind: 'text', value: text }];
  }
  const textSegment: WatermarkSegment = { kind: 'text', value: text };
  return iconAtEnd ? [textSegment, { kind: 'icon' }] : [{ kind: 'icon' }, textSegment];
}

export type WatermarkMetrics = {
  fontSize: number;
  margin: number;
  iconHeight: number;
  iconWidth: number;
  gap: number;
  badgePadX: number;
  badgePadY: number;
  radius: number;
  smallDiameter: number;
};

export function resolveWatermarkMetrics(
  width: number,
  height: number,
  size: ImageWatermarkSize = DEFAULT_IMAGE_WATERMARK_SIZE,
): WatermarkMetrics {
  const sizeScale = size === 'small' ? 0.75 : 1;
  const fontSize = Math.max(10, Math.min(40, Math.round(width * 0.024 * sizeScale)));
  const margin =
    width < 12 || height < 12
      ? 0
      : Math.max(2, Math.min(32, Math.round(Math.min(width, height) * 0.025)));
  const iconHeight = fontSize;
  const iconWidth = Math.round(iconHeight * IMAGE_WATERMARK_ICON_ASPECT);
  const gap = Math.round(fontSize * 0.35);
  const badgePadX = Math.round(fontSize * 0.8);
  const badgePadY = Math.round(fontSize * 0.425);
  const radius = Math.max(4, Math.round(fontSize * 0.925));
  const smallDiameter = Math.max(iconWidth, iconHeight) + badgePadX * 2;
  return {
    fontSize,
    margin,
    iconHeight,
    iconWidth,
    gap,
    badgePadX,
    badgePadY,
    radius,
    smallDiameter,
  };
}

function pickOption<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : fallback;
}

function interfaceLang(locale?: string | null): string {
  if (!locale) {
    return 'en';
  }
  return locale.slice(0, 2).toLowerCase();
}

export function isWatermarkEnabled(
  saved?: { enabled?: boolean } | null,
  watermark?: TPublicImageWatermarkConfig | null,
): boolean {
  if (watermark?.enabled !== true || watermark.userConfigurable !== true) {
    return false;
  }
  if (typeof saved?.enabled === 'boolean') {
    return saved.enabled;
  }
  return watermark.defaultEnabled !== false;
}

export function resolveWatermarkLanguageChoices(
  watermark?: TPublicImageWatermarkConfig | null,
): string[] {
  const languages = watermark?.languages ?? [];
  return languages.length > 1 ? languages : [];
}

export function resolveWatermarkOptions(
  saved?: {
    color?: string;
    size?: string;
    position?: string;
    language?: string;
  } | null,
  uiLanguage?: string | null,
  watermark?: TPublicImageWatermarkConfig | null,
): ResolvedWatermarkOptions {
  const languages = watermark?.languages?.length
    ? watermark.languages
    : [interfaceLang(uiLanguage)];
  const defaultLanguage =
    watermark?.language && watermark.language !== 'auto' && languages.includes(watermark.language)
      ? watermark.language
      : interfaceLang(uiLanguage);
  const language = pickOption(
    languages.length > 1 ? saved?.language : defaultLanguage,
    languages,
    languages.includes(defaultLanguage) ? defaultLanguage : languages[0],
  );
  return {
    color: pickOption(
      saved?.color,
      IMAGE_WATERMARK_COLORS,
      watermark?.color ?? DEFAULT_IMAGE_WATERMARK_COLOR,
    ),
    size: pickOption(
      saved?.size,
      IMAGE_WATERMARK_SIZES,
      watermark?.size ?? DEFAULT_IMAGE_WATERMARK_SIZE,
    ),
    position: pickOption(
      saved?.position,
      IMAGE_WATERMARK_OVERLAY_POSITIONS,
      watermark
        ? toImageWatermarkOverlayPosition(watermark.position)
        : DEFAULT_IMAGE_WATERMARK_OVERLAY_POSITION,
    ),
    language,
  };
}

export function resolveWatermarkLabelText(
  watermark: TPublicImageWatermarkConfig | null | undefined,
  language: string,
  fallback: string,
): string {
  if (!watermark) {
    return fallback;
  }
  return resolveWatermarkText(watermark.text, language);
}

export function watermarkAccessibleText(label: string, fallback: string): string {
  const text = splitWatermarkLabel(label).text;
  return text || fallback;
}

export function isLockedImageWatermark(
  generated: boolean,
  watermark?: TPublicImageWatermarkConfig | null,
): boolean {
  return generated && watermark?.enabled === true && watermark.userConfigurable !== true;
}

export function resolveWatermarkCornerInsets(
  position: ImageWatermarkOverlayPosition,
  margin: number,
): WatermarkCornerInsets {
  switch (position) {
    case 'topLeft':
      return { top: margin, left: margin };
    case 'topRight':
      return { top: margin, right: margin };
    case 'bottomLeft':
      return { bottom: margin, left: margin };
    case 'bottomRight':
    default:
      return { bottom: margin, right: margin };
  }
}

export function buildWatermarkState(
  enabled: boolean,
  partial?: Partial<WatermarkState> | null,
  uiLanguage?: string | null,
  watermark?: TPublicImageWatermarkConfig | null,
): WatermarkState {
  return {
    enabled,
    ...resolveWatermarkOptions(partial, uiLanguage, watermark),
  };
}

export function isAiGeneratedImageAttachment(
  attachment:
    | {
        context?: string | null;
        type?: string | null;
      }
    | null
    | undefined,
): boolean {
  if (attachment == null) {
    return false;
  }
  if (attachment.context === FileContext.image_generation) {
    return true;
  }
  if (typeof attachment.type !== 'string') {
    return false;
  }
  return imageGenTools.has(attachment.type);
}

function readWatermarkFromConfig(data: unknown): TPublicImageWatermarkConfig | undefined {
  if (data == null || typeof data !== 'object' || !('watermark' in data)) {
    return undefined;
  }
  const watermark = (data as { watermark?: TPublicImageWatermarkConfig }).watermark;
  return watermark;
}

function readCachedWatermark(
  queryClient: QueryClient,
  shareId?: string,
): TPublicImageWatermarkConfig | undefined {
  if (shareId) {
    return readWatermarkFromConfig(
      queryClient.getQueryData([QueryKeys.sharedStartupConfig, shareId]),
    );
  }
  const entries = queryClient.getQueriesData({ queryKey: [QueryKeys.startupConfig] });
  for (const [, data] of entries) {
    const watermark = readWatermarkFromConfig(data);
    if (watermark) {
      return watermark;
    }
  }
  return undefined;
}

export function useWatermark(enabled = true): TPublicImageWatermarkConfig | undefined {
  const queryClient = useQueryClient();
  const { isSharedConvo, shareId } = useMessagePartsHost().useShare();
  const sharedShareId = isSharedConvo === true && shareId ? shareId : undefined;
  const cached = useSyncExternalStore(
    (onStoreChange) => queryClient.getQueryCache().subscribe(onStoreChange),
    () => (enabled ? readCachedWatermark(queryClient, sharedShareId) : undefined),
    () => undefined,
  );
  const query = useQuery({
    queryKey: ['watermarkConfig', sharedShareId ?? 'startup'],
    enabled: enabled && cached == null && typeof fetch === 'function',
    staleTime: Infinity,
    queryFn: async () => {
      const path = sharedShareId
        ? `/api/share/${encodeURIComponent(sharedShareId)}/config`
        : '/api/config';
      const response = await fetch(`${apiBaseUrl()}${path}`, { credentials: 'include' });
      if (!response.ok) {
        return { watermark: undefined };
      }
      return (await response.json()) as { watermark?: TPublicImageWatermarkConfig };
    },
  });

  return cached ?? query.data?.watermark;
}

function cachedFileId(file: unknown): unknown {
  if (file == null || typeof file !== 'object' || !('file_id' in file)) {
    return undefined;
  }
  return file.file_id;
}

function patchCachedFileWatermark<T>(
  files: T[] | undefined,
  fileId: string,
  watermark: TSavedImageWatermark,
): T[] | undefined {
  if (!files) {
    return files;
  }
  return files.map((file) => (cachedFileId(file) === fileId ? { ...file, watermark } : file));
}

export function applyWatermarkToCachedMessages(
  messages: TMessage[] | undefined,
  messageId: string,
  fileId: string,
  watermark: TSavedImageWatermark,
): TMessage[] | undefined {
  if (!messages) {
    return messages;
  }
  return messages.map((message) => {
    if (message.messageId !== messageId) {
      return message;
    }
    return {
      ...message,
      attachments: patchCachedFileWatermark(message.attachments, fileId, watermark),
      files: patchCachedFileWatermark(message.files, fileId, watermark),
    };
  });
}

export function useUpdateWatermark(conversationId?: string | null): {
  updateWatermark: (args: {
    messageId: string;
    fileId: string;
    watermark: WatermarkState;
  }) => Promise<{ watermark: WatermarkState }>;
} {
  const queryClient = useQueryClient();
  const updateWatermark = useCallback(
    async ({
      messageId,
      fileId,
      watermark,
    }: {
      messageId: string;
      fileId: string;
      watermark: WatermarkState;
    }) => {
      if (!conversationId) {
        throw new Error('Missing conversationId');
      }
      const response = await fetch(
        `${apiBaseUrl()}/api/messages/${encodeURIComponent(conversationId)}/${encodeURIComponent(messageId)}/watermark`,
        {
          method: 'PUT',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            file_id: fileId,
            enabled: watermark.enabled,
            ...(watermark.color != null ? { color: watermark.color } : {}),
            ...(watermark.size != null ? { size: watermark.size } : {}),
            ...(watermark.position != null ? { position: watermark.position } : {}),
            ...(watermark.language != null ? { language: watermark.language } : {}),
          }),
        },
      );
      if (!response.ok) {
        throw new Error('Failed to update watermark');
      }
      const payload = (await response.json()) as { watermark: WatermarkState };
      queryClient.setQueryData<TMessage[]>([QueryKeys.messages, conversationId], (prev) =>
        applyWatermarkToCachedMessages(prev, messageId, fileId, payload.watermark),
      );
      return payload;
    },
    [conversationId, queryClient],
  );

  return { updateWatermark: updateWatermark };
}

export async function loadLabeledImageBlob({
  fileId,
  shareId,
  color,
  size,
  position,
  language,
  download = false,
}: {
  fileId: string;
  shareId?: string;
  color: ImageWatermarkColor;
  size: ImageWatermarkSize;
  position: ImageWatermarkOverlayPosition;
  language: string;
  download?: boolean;
}): Promise<Blob> {
  const params = new URLSearchParams({
    color,
    size,
    position: toWatermarkPosition(position),
    language,
  });
  if (download) {
    params.set('download', '1');
  }
  const labeledPath = shareId
    ? `/api/share/${encodeURIComponent(shareId)}/files/${encodeURIComponent(fileId)}/labeled`
    : `/api/files/${encodeURIComponent(fileId)}/labeled`;
  const response = await fetch(`${apiBaseUrl()}${labeledPath}?${params.toString()}`, {
    credentials: 'include',
  });
  if (!response.ok) {
    throw new Error('Failed to fetch labeled image');
  }
  const blob = await response.blob();
  if (blob.size === 0) {
    throw new Error('Failed to fetch labeled image');
  }
  return blob;
}
