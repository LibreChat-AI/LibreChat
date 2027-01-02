import { memo, useMemo } from 'react';
import { useLocation } from 'react-router-dom';
import { apiBaseUrl } from 'librechat-data-provider';
import { toAbsoluteLinkPath } from '@librechat/chat';
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import { MATH_REMARK, toFragmentHref, fragmentLinkProps } from '@librechat/chat/components';
import type { AnchorHTMLAttributes } from 'react';
import type { Options } from 'react-markdown';
import type { Element } from 'hast';
import {
  DETECT_HIGHLIGHT,
  toRehypePlugins,
  useRehypeModules,
} from '~/components/Chat/Messages/Content/rehype';
import { codeNoExecution, table } from '~/components/Chat/Messages/Content/MarkdownComponents';
import { useWorkspace } from '~/components/Workspace/presentation';
import GuardedLink from '~/components/Workspace/Page/GuardedLink';
import { skillHref } from '~/components/Skills/utils/links';
import remarkLang from '~/components/Skills/utils/lang';

const MARKDOWN_COMPONENTS = { code: codeNoExecution, table };
const REMARK_PLUGINS = [remarkLang, ...MATH_REMARK];
const URI_SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z\d+.-]*:/;
const TEL_PROTOCOL_PATTERN = /^tel:/i;

type MarkdownLinkProps = AnchorHTMLAttributes<HTMLAnchorElement> & { node?: Element };

interface SkillMarkdownLinkProps extends MarkdownLinkProps {
  skillId: string;
  currentFilePath: string;
}

function isRelativeFileLink(href: string): boolean {
  return (
    href.length > 0 &&
    !href.startsWith('/') &&
    !href.startsWith('#') &&
    !href.startsWith('?') &&
    !URI_SCHEME_PATTERN.test(href)
  );
}

function decodePath(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

function normalizeSkillPath(currentFilePath: string, targetPath: string): string {
  const currentDirectory = currentFilePath.split('/').slice(0, -1);

  return [...currentDirectory, ...decodePath(targetPath).split('/')]
    .reduce<string[]>((segments, segment) => {
      if (!segment || segment === '.') {
        return segments;
      }
      if (segment === '..') {
        segments.pop();
        return segments;
      }
      segments.push(segment);
      return segments;
    }, [])
    .join('/');
}

function getSkillFileRoute(
  workspace: boolean,
  skillId: string,
  currentFilePath: string,
  href: string,
  search = '',
): string | null {
  if (!skillId || !isRelativeFileLink(href)) {
    return null;
  }

  const suffixIndex = href.search(/[?#]/);
  const targetPath = suffixIndex === -1 ? href : href.slice(0, suffixIndex);
  const suffix = suffixIndex === -1 ? '' : href.slice(suffixIndex);
  const relativePath = normalizeSkillPath(currentFilePath, targetPath);

  if (!relativePath) {
    return null;
  }

  const route = skillHref(workspace, skillId, relativePath, search);
  return suffix.startsWith('?') ? `${route}&${suffix.slice(1)}` : `${route}${suffix}`;
}

function SkillMarkdownLink({
  node: _node,
  href,
  skillId,
  currentFilePath,
  children,
  ...props
}: SkillMarkdownLinkProps) {
  const workspace = useWorkspace();
  const { search } = useLocation();
  const fragment = toFragmentHref(href);

  if (fragment != null) {
    return (
      <a {...props} {...fragmentLinkProps(fragment)}>
        {children}
      </a>
    );
  }

  const fileRoute = href
    ? getSkillFileRoute(workspace, skillId, currentFilePath, href, search)
    : null;

  if (!fileRoute) {
    return (
      <a href={href} {...props}>
        {children}
      </a>
    );
  }

  return (
    <GuardedLink to={fileRoute} {...props}>
      {children}
    </GuardedLink>
  );
}

/** Leaves every scheme to `skillUrlTransform`: from 13.3 `mdast-util-to-hast` blanks `tel:` first. */
const SCHEME_OPTIONS: NonNullable<Options['remarkRehypeOptions']> & {
  allowDangerousProtocol: boolean;
} = { allowDangerousProtocol: true };

function skillUrlTransform(value: string): string {
  return TEL_PROTOCOL_PATTERN.test(value)
    ? value
    : toAbsoluteLinkPath(defaultUrlTransform(value), apiBaseUrl());
}

interface SkillMarkdownRendererProps {
  content: string;
  skillId: string;
  currentFilePath: string;
  className?: string;
}

function SkillMarkdownRenderer({
  content,
  skillId,
  currentFilePath,
  className,
}: SkillMarkdownRendererProps) {
  const rehypePlugins = toRehypePlugins(useRehypeModules(content, true), DETECT_HIGHLIGHT);
  const components = useMemo(
    () => ({
      ...MARKDOWN_COMPONENTS,
      a: (props: MarkdownLinkProps) => (
        <SkillMarkdownLink {...props} skillId={skillId} currentFilePath={currentFilePath} />
      ),
    }),
    [skillId, currentFilePath],
  );

  return (
    <ReactMarkdown
      /** @ts-ignore - PluggableList vs Pluggable[] shape drift */
      remarkPlugins={REMARK_PLUGINS}
      /** @ts-ignore - PluggableList vs Pluggable[] shape drift */
      rehypePlugins={rehypePlugins}
      components={components as unknown as Record<string, React.ElementType>}
      urlTransform={skillUrlTransform}
      remarkRehypeOptions={SCHEME_OPTIONS}
      className={
        className ?? 'markdown prose light text-text-primary w-full leading-[1.65rem] break-words'
      }
    >
      {content}
    </ReactMarkdown>
  );
}

export default memo(SkillMarkdownRenderer);
