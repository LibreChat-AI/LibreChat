import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  IMAGE_WATERMARK_COLORS,
  DEFAULT_IMAGE_WATERMARK_COLOR,
  DEFAULT_IMAGE_WATERMARK_POSITION,
  DEFAULT_IMAGE_WATERMARK_SIZE,
  IMAGE_WATERMARK_POSITIONS,
  IMAGE_WATERMARK_SIZES,
  FileContext,
  QueryKeys,
  apiBaseUrl,
  imageGenTools,
  request,
  resolveWatermarkText,
  splitWatermarkLabel,
  toWatermarkPosition,
} from 'librechat-data-provider';
import type {
  ImageWatermarkColor,
  ImageWatermarkLabelLanguage,
  ImageWatermarkPosition,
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
  position?: ImageWatermarkPosition;
  language?: ImageWatermarkLabelLanguage;
};

export type ResolvedWatermarkOptions = {
  color: ImageWatermarkColor;
  size: ImageWatermarkSize;
  position: ImageWatermarkPosition;
  language: ImageWatermarkLabelLanguage;
};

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
      saved?.position != null ? toWatermarkPosition(saved.position) : undefined,
      IMAGE_WATERMARK_POSITIONS,
      watermark ? toWatermarkPosition(watermark.position) : DEFAULT_IMAGE_WATERMARK_POSITION,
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
      const response = await request.authenticatedFetch(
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
  position: ImageWatermarkPosition;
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
  const response = await request.authenticatedFetch(
    `${apiBaseUrl()}${labeledPath}?${params.toString()}`,
    {
      credentials: 'include',
    },
  );
  if (!response.ok) {
    throw new Error('Failed to fetch labeled image');
  }
  const blob = await response.blob();
  if (blob.size === 0) {
    throw new Error('Failed to fetch labeled image');
  }
  return blob;
}

const LABELED_IMAGE_CACHE_LIMIT = 32;
const labeledImageCache = new Map<string, Blob>();

function labeledImageCacheKey({
  fileId,
  originalSrc,
  color,
  size,
  position,
  language,
}: {
  fileId?: string;
  originalSrc: string;
  color: ImageWatermarkColor;
  size: ImageWatermarkSize;
  position: ImageWatermarkPosition;
  language: string;
}): string {
  const identity = fileId ? `file:${fileId}` : `src:${originalSrc}`;
  return `${identity}|${color}|${size}|${position}|${language}`;
}

function readLabeledImageCache(key: string): Blob | undefined {
  const blob = labeledImageCache.get(key);
  if (!blob) {
    return undefined;
  }
  labeledImageCache.delete(key);
  labeledImageCache.set(key, blob);
  return blob;
}

function writeLabeledImageCache(key: string, blob: Blob): void {
  if (labeledImageCache.has(key)) {
    labeledImageCache.delete(key);
  }
  labeledImageCache.set(key, blob);
  while (labeledImageCache.size > LABELED_IMAGE_CACHE_LIMIT) {
    const oldest = labeledImageCache.keys().next().value;
    if (oldest == null) {
      break;
    }
    labeledImageCache.delete(oldest);
  }
}

export function resetLabeledImageCache(): void {
  labeledImageCache.clear();
}

export function useLabeledImageSrc({
  originalSrc,
  fileId,
  shareId,
  labelVisible,
  color,
  size,
  position,
  language,
}: {
  originalSrc: string;
  fileId?: string;
  shareId?: string;
  labelVisible: boolean;
  color: ImageWatermarkColor;
  size: ImageWatermarkSize;
  position: ImageWatermarkPosition;
  language: string;
}): string {
  const cacheKey = useMemo(() => {
    if (!labelVisible || !originalSrc || !fileId) {
      return null;
    }
    return labeledImageCacheKey({ fileId, originalSrc, color, size, position, language });
  }, [color, fileId, labelVisible, language, originalSrc, position, size]);

  const [bakedUrl, setBakedUrl] = useState<string | null>(null);
  const bakedUrlRef = useRef<string | null>(null);

  const replaceBakedUrl = useCallback((next: string | null) => {
    const previous = bakedUrlRef.current;
    bakedUrlRef.current = next;
    setBakedUrl(next);
    if (previous && previous !== next) {
      URL.revokeObjectURL(previous);
    }
  }, []);

  useEffect(() => {
    return () => {
      if (bakedUrlRef.current) {
        URL.revokeObjectURL(bakedUrlRef.current);
        bakedUrlRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!cacheKey || !fileId) {
      replaceBakedUrl(null);
      return;
    }

    let cancelled = false;
    const publish = (blob: Blob) => {
      if (!cancelled) {
        replaceBakedUrl(URL.createObjectURL(blob));
      }
    };

    const cached = readLabeledImageCache(cacheKey);
    if (cached) {
      publish(cached);
      return () => {
        cancelled = true;
      };
    }

    void (async () => {
      try {
        const labeled = await loadLabeledImageBlob({
          fileId,
          shareId,
          color,
          size,
          position,
          language,
        });
        if (cancelled) {
          return;
        }
        writeLabeledImageCache(cacheKey, labeled);
        publish(labeled);
      } catch {
        if (!cancelled) {
          replaceBakedUrl(null);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [cacheKey, color, fileId, language, position, replaceBakedUrl, shareId, size]);

  return bakedUrl ?? originalSrc;
}
