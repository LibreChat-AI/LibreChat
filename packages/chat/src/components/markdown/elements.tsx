import React, { memo, useMemo, useRef, useState, useEffect, useContext, useCallback } from 'react';
import { ImageOff } from 'lucide-react';
import { Button, cn, useLocalize } from '@librechat/client';
import type { TFile, TAttachmentMetadata } from 'librechat-data-provider';
import type { Element, ElementContent } from 'hast';
import type { MediaSources } from '../../react/parts/media';
import {
  ConversationFilesContext,
  ProtectedImageContext,
  useMediaBase,
  useMediaContext,
  useProtectedImage,
  getProtectedImagePath,
} from '../../react/parts/media';
import {
  resolveInlineMedia,
  resolveSandboxLink,
  toAbsoluteFilePath,
  toAbsoluteLinkPath,
  findAttachmentByPath,
} from '../../core/media';
import {
  markImagePainted,
  cacheImageDimensions,
  parseImageDimensions,
  getCachedImageDimensions,
} from '../../core/dimensions';
import { useCodeBlockContext } from '../../react/parts/codeIndex';
import { toFragmentHref, fragmentLinkProps } from './anchor';
import { strongDirection } from '../../core/direction';
import { useMessagePartsHost } from '../../react/host';
import { triggerDownload } from '../../core/download';
import { selectContents } from '../../core/selection';
import { VISUAL_LANGUAGE } from '../../core/visual';
import CodeBlock from '../parts/CodeBlock';
import Visual from '../visual/Visual';

type TCodeProps = {
  inline?: boolean;
  className?: string;
  children: React.ReactNode;
};

/** Only the exact word: \w+ stops early, so it would also take a `visual-basic` fence. */
const VISUAL_CLASS = new RegExp(`(?:^|\\s)language-${VISUAL_LANGUAGE}(?:\\s|$)`);

const isSingleLineCode = (children: React.ReactNode): boolean => {
  if (typeof children === 'string') {
    return !children.includes('\n');
  }
  if (Array.isArray(children)) {
    return children.every((child) => typeof child === 'string' && !child.includes('\n'));
  }
  return false;
};

export const code: React.ElementType = memo(function MarkdownCode({
  className,
  children,
}: TCodeProps) {
  const { renderCodeBlock, renderMermaid } = useMessagePartsHost();
  const match = /language-(\w+)/.exec(className ?? '');
  const lang = match && match[1];
  const isMath = lang === 'math';
  const isMermaid = lang === 'mermaid';
  const isVisual = VISUAL_CLASS.test(className ?? '');
  const isSingleLine = isSingleLineCode(children);

  const { getNextIndex, getNextMermaidIndex, resetCounter } = useCodeBlockContext();
  const blockIndex = useRef(getNextIndex(isMath || isMermaid || isVisual || isSingleLine)).current;
  /* Mermaid fences do not consume a code-block index, so every one of them in a
   * message would otherwise share `blockIndex` and collapse onto a single
   * artifact id. They carry their own sequence instead. */
  const mermaidIndex = useRef(isMermaid ? getNextMermaidIndex() : -1).current;

  useEffect(() => {
    resetCounter();
  }, [children, resetCounter]);

  if (isMath) {
    return <>{children}</>;
  } else if (isVisual) {
    return <Visual>{children}</Visual>;
  } else if (isMermaid && renderMermaid) {
    const content = typeof children === 'string' ? children : String(children);
    return <>{renderMermaid({ code: content, id: `mermaid-${mermaidIndex}`, guarded: true })}</>;
  } else if (isSingleLine) {
    return (
      <code onDoubleClick={selectContents} className={className}>
        {children}
      </code>
    );
  } else if (renderCodeBlock && !isMermaid) {
    return (
      <>
        {renderCodeBlock({
          blockIndex,
          executable: true,
          lang: lang ?? 'text',
          codeChildren: children,
        })}
      </>
    );
  } else {
    return <CodeBlock lang={lang ?? 'text'} codeChildren={children} allowExecution={false} />;
  }
});
code.displayName = 'MarkdownCode';

export const codeNoExecution: React.ElementType = memo(function MarkdownCodeNoExecution({
  className,
  children,
}: TCodeProps) {
  const { renderCodeBlock, renderMermaid } = useMessagePartsHost();
  const match = /language-(\w+)/.exec(className ?? '');
  const lang = match && match[1];

  if (lang === 'math') {
    return children;
  } else if (VISUAL_CLASS.test(className ?? '')) {
    return <Visual>{children}</Visual>;
  } else if (lang === 'mermaid' && renderMermaid) {
    const content = typeof children === 'string' ? children : String(children);
    return <>{renderMermaid({ code: content, guarded: false })}</>;
  } else if (isSingleLineCode(children)) {
    return (
      <code onDoubleClick={selectContents} className={className}>
        {children}
      </code>
    );
  } else if (renderCodeBlock && lang !== 'mermaid') {
    return (
      <>{renderCodeBlock({ executable: false, lang: lang ?? 'text', codeChildren: children })}</>
    );
  } else {
    return <CodeBlock lang={lang ?? 'text'} codeChildren={children} allowExecution={false} />;
  }
});
codeNoExecution.displayName = 'MarkdownCodeNoExecution';

/** A host with no file download: the link stays an ordinary link, and this is never called. */
const noDownload = (): Promise<undefined> => Promise.resolve(undefined);
const useNoDownload = (): (() => Promise<undefined>) => noDownload;

type TAnchorProps = React.AnchorHTMLAttributes<HTMLAnchorElement> & {
  node?: Element;
};

export const a: React.ElementType = memo(function MarkdownAnchor({
  href,
  children,
  node: _node,
  target: _target,
  onClick: _onClick,
  ...rest
}: TAnchorProps) {
  const {
    useUser,
    useToast,
    useMessage,
    renderFileLink,
    useFileDownload = useNoDownload,
  } = useMessagePartsHost();
  const user = useUser();
  const showToast = useToast();
  const localize = useLocalize();
  const { messageId } = useMessage();
  const { filesByName, attachmentsByName } = useMediaContext();
  const conversationFiles = useContext(ConversationFilesContext);
  const base = useMediaBase();
  const canLoadProtectedImage = useContext(ProtectedImageContext) != null;
  const fragment = toFragmentHref(href);
  const sandbox = resolveSandboxLink(href, filesByName, conversationFiles, messageId);

  const {
    file_id = '',
    filename = '',
    filepath,
  } = useMemo(() => {
    if (fragment != null) {
      return { file_id: '', filename: '', filepath: '' };
    }
    const pattern = new RegExp(`(?:files|outputs)/${user?.id}/([^\\s]+)`);
    const match = (href ?? '').match(pattern);
    if (match && match[0]) {
      const path = match[0];
      const parts = path.split('/');
      const name = parts.pop();
      const file_id = parts.pop();
      return { file_id, filename: name, filepath: path };
    }
    return { file_id: '', filename: '', filepath: '' };
  }, [user?.id, href, fragment]);

  const downloadFile = useFileDownload(file_id);
  // A linked image can render a consent button. Keep that button outside the link
  // so keyboard and assistive technology users get two independent actions.
  const images: React.ReactNode[] = [];
  const imageLabels: string[] = [];
  const imageOccurrences = new Map<string, number>();
  const extract = (child: React.ReactNode): React.ReactNode => {
    if (
      !React.isValidElement<{
        src?: string;
        alt?: string;
        node?: Element;
        children?: React.ReactNode;
      }>(child)
    )
      return child;
    if (
      child.type === img &&
      resolveMarkdownImage(child.props.src, base, attachmentsByName, canLoadProtectedImage).remote
    ) {
      const alt = child.props.alt?.trim();
      if (alt) imageLabels.push(alt);
      const offset = child.props.node?.position?.start.offset;
      let key: string;
      if (offset != null) {
        key = `markdown:${offset}`;
      } else {
        const source = child.props.src ?? '';
        const occurrence = imageOccurrences.get(source) ?? 0;
        imageOccurrences.set(source, occurrence + 1);
        key = `source:${source}:${occurrence}`;
      }
      images.push(React.cloneElement(child, { key }));
      return null;
    }
    if (child.props.children == null) return child;
    const previous = images.length;
    const label = React.Children.map(child.props.children, extract);
    if (previous === images.length) return child;
    return label?.length ? React.cloneElement(child, {}, label) : null;
  };
  const hasLabel = (child: React.ReactNode): boolean => {
    if (typeof child === 'string') return child.trim().length > 0;
    if (!React.isValidElement<{ children?: React.ReactNode }>(child)) return false;
    return child.type === img || React.Children.toArray(child.props.children).some(hasLabel);
  };
  const text = React.Children.map(children, extract);
  const separateImage = images.length > 0;
  let linkText = children;
  if (separateImage) {
    linkText = text?.some(hasLabel)
      ? text
      : imageLabels.join(' · ') || localize('com_ui_open_link');
  }
  const wrapLink = (link: React.ReactNode) =>
    separateImage ? (
      <>
        {images} {link}
      </>
    ) : (
      link
    );
  if (fragment != null) {
    return wrapLink(
      <a {...rest} {...fragmentLinkProps(fragment)}>
        {linkText}
      </a>,
    );
  }

  const props: { target?: string; onClick?: React.MouseEventHandler } = { target: '_blank' };

  /** `/mnt/data/...` exists only inside the sandbox, so the browser would request
   *  it from this app and land on the SPA's 404. Link the attachment the run
   *  produced, or leave plain text when there is none. */
  if (sandbox.isSandboxPath) {
    const { attachment } = sandbox;
    if (!attachment?.filepath) {
      return <span>{children}</span>;
    }
    const file = attachment as TFile;
    const link = {
      href: attachment.filepath,
      filename: attachment.filename ?? '',
      file_id: file.file_id,
      user: file.user,
      source: file.source,
    };
    const customLink = renderFileLink?.({ ...link, children: linkText });
    if (customLink != null) {
      return wrapLink(customLink);
    }
    return wrapLink(
      <a {...rest} href={toAbsoluteFilePath(link.href, base)} rel="noopener noreferrer" {...props}>
        {linkText}
      </a>,
    );
  }

  if (!file_id || !filename || useFileDownload === useNoDownload) {
    return wrapLink(
      <a {...rest} href={href ? toAbsoluteLinkPath(href, base) : href} {...props}>
        {linkText}
      </a>,
    );
  }

  const handleDownload = async (event: React.MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault();
    try {
      const url = await downloadFile();
      if (url == null || url === '') {
        console.error('Error downloading file: No data found');
        showToast({
          status: 'error',
          message: localize('com_ui_download_error'),
        });
        return;
      }
      triggerDownload(url, filename);
    } catch (error) {
      console.error('Error downloading file:', error);
    }
  };

  props.onClick = handleDownload;
  props.target = '_blank';

  const domainServerBaseUrl = `${base}/api`;

  return wrapLink(
    <a
      {...rest}
      href={
        filepath?.startsWith('files/')
          ? `${domainServerBaseUrl}/${filepath}`
          : `${domainServerBaseUrl}/files/${filepath}`
      }
      {...props}
    >
      {linkText}
    </a>,
  );
});
a.displayName = 'MarkdownAnchor';

type TParagraphProps = {
  children: React.ReactNode;
};

export const p: React.ElementType = memo(function MarkdownParagraph({ children }: TParagraphProps) {
  return (
    <p dir="auto" className="mb-2 whitespace-pre-wrap">
      {children}
    </p>
  );
});
p.displayName = 'MarkdownParagraph';

type TBlockProps = React.HTMLAttributes<HTMLElement> & { node?: Element };

/** Resolves direction per block so a mixed-language reply is not laid out by its first character. */
const withAutoDir = (Tag: 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6'): React.ElementType => {
  const Block: React.ElementType = memo(function MarkdownBlock({
    node: _node,
    ...props
  }: TBlockProps) {
    return <Tag dir="auto" {...props} />;
  });
  Block.displayName = `Markdown${Tag.toUpperCase()}`;
  return Block;
};

/** First strong direction of a subtree's text, skipping code, which is always left-to-right. */
const nodeDirection = (node: Element | ElementContent): 'ltr' | 'rtl' | null => {
  if (node.type === 'text') {
    return strongDirection(node.value);
  }
  if (node.type !== 'element' || node.tagName === 'code' || node.tagName === 'pre') {
    return null;
  }
  for (const child of node.children) {
    const direction = nodeDirection(child);
    if (direction != null) {
      return direction;
    }
  }
  return null;
};

/**
 * Quotes and lists hold paragraphs that carry their own `dir="auto"`, and the browser's
 * `dir="auto"` skips those, so a container would resolve to LTR whatever its text. Resolve it
 * from the subtree instead, and inherit when there is no strong character. A list takes one
 * direction so its markers and indent stay on the same side.
 */
const withContentDir = (Tag: 'ul' | 'ol' | 'blockquote'): React.ElementType => {
  const Block: React.ElementType = memo(function MarkdownContainer({
    node,
    ...props
  }: TBlockProps) {
    const dir = node != null ? (nodeDirection(node) ?? undefined) : undefined;
    return <Tag dir={dir} {...props} />;
  });
  Block.displayName = `Markdown${Tag.toUpperCase()}`;
  return Block;
};

export const ul: React.ElementType = withContentDir('ul');
export const ol: React.ElementType = withContentDir('ol');
export const h1: React.ElementType = withAutoDir('h1');
export const h2: React.ElementType = withAutoDir('h2');
export const h3: React.ElementType = withAutoDir('h3');
export const h4: React.ElementType = withAutoDir('h4');
export const h5: React.ElementType = withAutoDir('h5');
export const h6: React.ElementType = withAutoDir('h6');
export const blockquote: React.ElementType = withContentDir('blockquote');

type TTableProps = {
  children: React.ReactNode;
  node?: Element;
};

/** One direction for the whole table, so cell borders and corners stay on a single frame. */
export const table: React.ElementType = memo(function MarkdownTable({
  children,
  node,
}: TTableProps) {
  const dir = node != null ? (nodeDirection(node) ?? undefined) : undefined;
  return (
    <div dir={dir} className="markdown-table-wrapper w-full max-w-full">
      <table>{children}</table>
    </div>
  );
});
table.displayName = 'MarkdownTable';

type TImageProps = {
  src?: string;
  alt?: string;
  title?: string;
  width?: number | string;
  height?: number | string;
  loading?: React.ImgHTMLAttributes<HTMLImageElement>['loading'];
  decoding?: React.ImgHTMLAttributes<HTMLImageElement>['decoding'];
  className?: string;
};

function remoteImageURL(source: string | undefined): string | undefined {
  if (!source) {
    return;
  }
  try {
    const documentURL =
      typeof window === 'undefined' ? 'https://invalid.invalid/' : window.location.href;
    const documentOrigin = new URL(documentURL).origin;
    const url = new URL(source, typeof document === 'undefined' ? documentURL : document.baseURI);
    if ((url.protocol === 'https:' || url.protocol === 'http:') && url.origin !== documentOrigin) {
      return url.href;
    }
  } catch {
    return;
  }
}

function resolveMarkdownImage(
  source: string | undefined,
  base: string,
  attachmentsByName: MediaSources['attachmentsByName'],
  canLoadProtectedImage: boolean,
) {
  const named = resolveInlineMedia(source, attachmentsByName);
  const attachment = named ?? findAttachmentByPath(source, attachmentsByName, base);
  const path = named?.filepath ?? source;
  const resolved = path ? toAbsoluteFilePath(path, base) : path;
  return {
    resolved,
    attachment: attachment as (TFile & TAttachmentMetadata) | undefined,
    remote:
      attachment || (canLoadProtectedImage && getProtectedImagePath(resolved, base))
        ? undefined
        : remoteImageURL(resolved),
  };
}

export const img: React.ElementType = memo(function MarkdownImage({
  src,
  alt,
  title,
  width,
  height,
  loading,
  decoding,
  className,
}: TImageProps) {
  const localize = useLocalize();
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const baseURL = useMediaBase();
  const canLoadProtectedImage = useContext(ProtectedImageContext) != null;
  /** A model writing `![DTI](5_dti.png)` is naming a file its run produced,
   *  not a path the browser can fetch. Resolving the reference against the
   *  turn's attachments is what turns those into the chart instead of a
   *  broken-image glyph; an unmatched source keeps its original behavior. */
  const { attachmentsByName } = useMediaContext();

  const { resolved, attachment, remote } = useMemo(
    () => resolveMarkdownImage(src, baseURL, attachmentsByName, canLoadProtectedImage),
    [src, baseURL, attachmentsByName, canLoadProtectedImage],
  );
  const [allowed, setAllowed] = useState<string>();
  const restoreFocus = useRef(false);
  const focusAfterConsent = useCallback((element: HTMLElement | null) => {
    if (element && restoreFocus.current) {
      restoreFocus.current = false;
      element.focus();
    }
  }, []);
  const blocked = remote != null && remote !== allowed;
  const image = useProtectedImage(blocked ? undefined : (remote ?? resolved));
  const fixedSrc = image.url;

  const dims = useMemo(() => {
    const explicit = parseImageDimensions(width, height);
    if (explicit) {
      return explicit;
    }
    const stored = parseImageDimensions(attachment?.width, attachment?.height);
    if (stored) {
      return stored;
    }
    return getCachedImageDimensions(fixedSrc);
  }, [width, height, attachment?.width, attachment?.height, fixedSrc]);

  useEffect(() => {
    if (dims && fixedSrc) {
      cacheImageDimensions(fixedSrc, dims.width, dims.height);
    }
  }, [dims, fixedSrc]);

  const handleLoad = useCallback(
    (event: React.SyntheticEvent<HTMLImageElement>) => {
      if (!fixedSrc) {
        return;
      }
      markImagePainted(fixedSrc);
      cacheImageDimensions(
        fixedSrc,
        event.currentTarget.naturalWidth,
        event.currentTarget.naturalHeight,
      );
    },
    [fixedSrc],
  );

  const handleError = useCallback(
    (event: React.SyntheticEvent<HTMLImageElement>) => {
      if (fixedSrc) {
        restoreFocus.current = remote != null && event.currentTarget === document.activeElement;
        setFailedSrc(fixedSrc);
      }
    },
    [fixedSrc, remote],
  );

  if (blocked) {
    const label = localize('com_ui_image_load_external_from', { 0: new URL(remote).hostname });
    return (
      <Button
        type="button"
        variant="outline"
        className={cn('h-auto max-w-full break-all whitespace-normal', className)}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          restoreFocus.current = event.currentTarget === document.activeElement;
          setAllowed(remote);
        }}
      >
        {alt?.trim() ? `${label} · ${alt.trim()}` : label}
      </Button>
    );
  }

  const hasError = image.failed || Boolean(fixedSrc && failedSrc === fixedSrc);
  if (hasError) {
    const altLabel = alt?.trim();
    const unavailableText = localize('com_ui_image_unavailable');
    const ariaLabel = altLabel ? `${altLabel} — ${unavailableText}` : unavailableText;
    return (
      <span
        role="img"
        aria-label={ariaLabel}
        title={title ?? altLabel ?? unavailableText}
        data-testid="markdown-image-fallback"
        tabIndex={remote ? -1 : undefined}
        ref={focusAfterConsent}
        className={cn(
          'border-border-light bg-surface-secondary text-text-secondary my-2 inline-flex max-w-full items-center gap-2 rounded-lg border px-3 py-2 align-middle text-sm',
          className,
        )}
      >
        <ImageOff className="size-4 shrink-0" aria-hidden="true" />
        <span className="min-w-0 truncate">
          {altLabel ? (
            <>
              <span className="text-text-primary">{altLabel}</span>
              <span className="text-text-secondary">{` · ${unavailableText}`}</span>
            </>
          ) : (
            unavailableText
          )}
        </span>
      </span>
    );
  }

  return (
    <img
      src={fixedSrc}
      tabIndex={remote ? -1 : undefined}
      ref={focusAfterConsent}
      referrerPolicy={remote ? 'no-referrer' : undefined}
      alt={alt}
      title={title}
      width={dims?.width}
      height={dims?.height}
      loading={loading}
      decoding={decoding}
      className={dims ? cn('h-auto max-w-full', className) : className}
      onLoad={handleLoad}
      onError={handleError}
    />
  );
});
img.displayName = 'MarkdownImage';

/** The elements LibreChat draws a reply's markdown with, in the shape `react-markdown` takes. */
export const markdownElements: { [nodeType: string]: React.ElementType } = {
  code,
  a,
  p,
  img,
  table,
  ul,
  ol,
  h1,
  h2,
  h3,
  h4,
  h5,
  h6,
  blockquote,
};

/** The same for a preview, such as a prompt or a skill: its code blocks run nothing. */
export const markdownPreviewElements: { [nodeType: string]: React.ElementType } = {
  ...markdownElements,
  code: codeNoExecution,
};
