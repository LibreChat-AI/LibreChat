import { Fragment, useMemo } from 'react';
import { ScrollText } from 'lucide-react';
import { EmptyState } from '@librechat/client';
import SkillMarkdownRenderer from '~/components/Skills/display/SkillMarkdownRenderer';
import { parseFrontmatter } from '~/components/Skills/utils';
import { useLocalize } from '~/hooks';

const SKIP_KEYS = new Set(['name', 'description']);

/** A markdown file as a reader sees it: the frontmatter beside its keys, then the rendered
 *  body. The name and description already have fields of their own on the page. */
export default function Preview({
  content,
  skillId,
  path,
  skipKeys = SKIP_KEYS,
}: {
  content: string;
  skillId: string;
  path: string;
  skipKeys?: Set<string>;
}) {
  const localize = useLocalize();
  const parsed = useMemo(() => parseFrontmatter(content, skipKeys), [content, skipKeys]);
  if (content.trim() === '') {
    return <EmptyState icon={ScrollText} title={localize('com_ui_skill_instructions_empty')} />;
  }
  return (
    <>
      {parsed.fields.length > 0 && (
        <dl className="mb-3 grid grid-cols-[fit-content(40%)_minmax(0,1fr)] items-baseline gap-x-8 gap-y-2">
          {parsed.fields.map(({ key, value }) => (
            <Fragment key={key}>
              <dt className="text-text-secondary min-w-0 text-xs break-words">{key}</dt>
              <dd className="text-text-primary min-w-0 text-sm break-words">{value}</dd>
            </Fragment>
          ))}
        </dl>
      )}
      <SkillMarkdownRenderer content={parsed.body} skillId={skillId} currentFilePath={path} />
    </>
  );
}
