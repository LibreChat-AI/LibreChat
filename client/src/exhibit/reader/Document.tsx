import { isValidElement, useEffect } from 'react';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import ReactMarkdown from 'react-markdown';
import type { ComponentPropsWithoutRef, ReactNode } from 'react';
import type { Components, Options } from 'react-markdown';
import type { Plugins } from './plugins';
import { reportReady } from './report';
import Diagram from './Diagram';

const EXTERNAL = /^(?:https?|mailto):/i;

function Pre({ children }: ComponentPropsWithoutRef<'pre'>) {
  if (isValidElement<{ className?: string; children?: ReactNode }>(children)) {
    const { className = '', children: content } = children.props;
    const classes = className.split(' ');
    if (classes.includes('language-mermaid')) {
      return <Diagram source={String(content)} />;
    }
    /** A formula keeps the code block it was written in, which would draw a box around it. */
    if (classes.includes('math-display')) {
      return <div>{content}</div>;
    }
  }
  return <pre tabIndex={0}>{children}</pre>;
}

/** Only links to other sites lead anywhere: the frame shows this page and nothing else. */
function Link({ href = '', children }: ComponentPropsWithoutRef<'a'>) {
  return EXTERNAL.test(href) ? <a href={href}>{children}</a> : <span>{children}</span>;
}

function Table({ children }: ComponentPropsWithoutRef<'table'>) {
  return (
    <div data-part="table" tabIndex={0}>
      <table>{children}</table>
    </div>
  );
}

interface DocumentProps {
  source: string;
  /** Address of the document, which its images are relative to. */
  url: string;
  /** Address all files of the artifact start with. */
  filesUrl: string;
  plugins: Plugins;
}

export default function Document({ source, url, filesUrl, plugins }: DocumentProps) {
  useEffect(reportReady, []);

  /**
   * An image from another server would tell that server who reads the document and when. The
   * response policy blocks it, so it is offered as a link.
   */
  function Image({ src = '', alt = '' }: ComponentPropsWithoutRef<'img'>) {
    const address = URL.canParse(src, url) ? new URL(src, url).href : '';
    return address.startsWith(filesUrl) ? (
      <img src={address} alt={alt} />
    ) : (
      <Link href={src}>{alt || src}</Link>
    );
  }
  const components: Components = { pre: Pre, a: Link, img: Image, table: Table };
  return (
    <article>
      <ReactMarkdown
        remarkPlugins={[
          [remarkGfm, { singleTilde: false }],
          [remarkMath, { singleDollarTextMath: false }],
        ]}
        rehypePlugins={plugins as Options['rehypePlugins']}
        components={components}
      >
        {source}
      </ReactMarkdown>
    </article>
  );
}
