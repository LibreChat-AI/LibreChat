import { useContext, useEffect, useMemo, useRef } from 'react';
import { visit } from 'unist-util-visit';
import { useLocation } from 'react-router-dom';
import { remarkArtifactDirective } from '@librechat/chat';
import { ArtifactRevisionsContext, useIsPartsPreview } from '@librechat/chat/react';
import type { Extension } from 'mdast-util-from-markdown';
import type { ReactNode } from 'react';
import type { Plugin } from 'unified';
import type { Root } from 'mdast';
import type { Artifact } from '~/common';
import { useMessageContext, useArtifactContext } from '~/Providers';
import { extractContent, isArtifactRoute } from '~/utils';
import { normalizeArtifactType } from '~/utils/artifacts';
import ArtifactButton from './ArtifactButton';

/**
 * Track the exact body and closing-fence offsets of container artifacts, plus whether a
 * direct code child came from a fenced block (vs. an indented 4-space block). An implicitly
 * closed container has no second fence token, even when it parses at EOF.
 */
const trackClosers: Extension = {
  enter: {
    directiveContainerContent(token) {
      const node = this.stack.at(-1);
      if (node?.type === 'containerDirective' && node.name === 'artifact') {
        node.data = { ...node.data, artifactContentStart: token.start.offset };
      }
    },
    codeFencedFenceSequence() {
      const code = this.stack.at(-1);
      const parent = this.stack.at(-2);
      if (
        code?.type === 'code' &&
        parent?.type === 'containerDirective' &&
        parent.name === 'artifact'
      ) {
        parent.data = { ...parent.data, artifactFencedChild: code };
      }
    },
  },
  exit: {
    directiveContainerFence(token) {
      const node = this.stack.at(-1);
      if (
        node?.type === 'containerDirective' &&
        node.name === 'artifact' &&
        node.position?.start.offset !== token.start.offset
      ) {
        node.data = {
          ...node.data,
          artifactCloseStart: token.start.offset,
          artifactCloseOffset: token.end.offset,
        };
      }
    },
  },
};

type Completion = 'open' | 'closing' | 'closed';

/**
 * Extract the verbatim source between the opening line and the closing `:::` line of a
 * container artifact, mirroring the range `getSearchRange` in `packages/api/src/artifacts/update.ts`
 * edits against when content is not wrapped in a single fenced code block.
 */
function rawArtifactBody(source: string, contentStart: number, closeStart: number): string {
  const prevNewline = Math.max(
    source.lastIndexOf('\n', closeStart - 1),
    source.lastIndexOf('\r', closeStart - 1),
  );
  const closeLineStart = Math.max(contentStart, prevNewline + 1);
  return source.slice(contentStart, closeLineStart).replace(/\r\n?/g, '\n');
}

export const artifactPlugin: Plugin<[], Root> = function () {
  remarkArtifactDirective.call(this);
  const data = this.data() as { fromMarkdownExtensions?: Array<Extension | Extension[]> };
  (data.fromMarkdownExtensions ??= []).push(trackClosers);

  return (tree, file) => {
    const source = String(file.value);
    visit(tree, ['textDirective', 'leafDirective', 'containerDirective'], (node, index, parent) => {
      if (node.type === 'textDirective') {
        if (parent && Array.isArray(parent.children) && typeof index === 'number') {
          parent.children[index] = { type: 'text', value: `:${node.name}` };
        }
        return;
      }
      if (
        (node.type !== 'leafDirective' && node.type !== 'containerDirective') ||
        node.name !== 'artifact'
      ) {
        return;
      }
      let artifactCompletion: Completion = 'open';
      let artifactContent: string | undefined;
      const close = node.data?.artifactCloseOffset;
      if (node.type === 'leafDirective') {
        artifactCompletion = 'closed';
      } else if (typeof close === 'number') {
        artifactCompletion = close < source.length ? 'closed' : 'closing';
        const isSingleFencedCode =
          node.children.length === 1 &&
          node.children[0].type === 'code' &&
          node.data?.artifactFencedChild === node.children[0];
        if (!isSingleFencedCode) {
          const contentStart = node.data?.artifactContentStart;
          const closeStart = node.data?.artifactCloseStart;
          if (typeof contentStart === 'number' && typeof closeStart === 'number') {
            artifactContent = rawArtifactBody(source, contentStart, closeStart);
            // Unfenced bodies are handed straight to `Artifact` via `artifactContent`; clearing
            // parsed markdown children avoids running downstream text/code plugins on discarded nodes.
            node.children = [];
          }
        }
      }
      node.data = {
        ...node.data,
        hName: 'artifact',
        hProperties: { ...node.attributes, artifactCompletion, artifactContent },
      };
    });
  };
};

interface ArtifactProps {
  title?: string;
  type?: string;
  identifier?: string;
  artifactCompletion?: Completion;
  artifactContent?: string;
  children?: ReactNode;
  node?: unknown;
}

export function Artifact({
  title,
  type,
  identifier,
  artifactCompletion = 'closed',
  artifactContent,
  children,
}: ArtifactProps) {
  const { pathname } = useLocation();
  const isPreview = useIsPartsPreview();
  const { messageId, isSubmitting, isLatestMessage, nextType } = useMessageContext();
  const { getNextIndex, resetCounter, provisionalEnd } = useArtifactContext();
  const index = useRef(getNextIndex(false)).current;
  const revision = useContext(ArtifactRevisionsContext)?.[index] ?? 0;
  useEffect(resetCounter);

  const streaming = isSubmitting === true && isLatestMessage !== false && nextType == null;
  const complete =
    artifactCompletion === 'closed' ||
    (artifactCompletion === 'closing' && !(streaming && provisionalEnd));
  const displayTitle = title ?? 'untitled';
  const normalizedType = normalizeArtifactType(type ?? 'unknown');
  const id = `${identifier ?? 'lc-no-identifier'}_${type ?? 'unknown'}_${displayTitle}_${messageId}`
    .replace(/\s+/g, '_')
    .toLowerCase();
  const content = complete ? (artifactContent ?? extractContent(children)) : undefined;
  const artifact = useMemo<Artifact | null>(
    () =>
      content == null
        ? null
        : {
            id,
            identifier,
            title: displayTitle,
            type: normalizedType,
            messageId,
            index,
            revision,
            content,
            lastUpdateTime: Date.now(),
          },
    [id, identifier, displayTitle, normalizedType, messageId, index, revision, content],
  );

  if (title == null && type == null && identifier == null) {
    return null;
  }

  return (
    <ArtifactButton
      artifact={artifact}
      identifier={identifier}
      title={title}
      type={normalizedType}
      streaming={streaming}
      canOpen={!isPreview && isArtifactRoute(pathname)}
    />
  );
}
