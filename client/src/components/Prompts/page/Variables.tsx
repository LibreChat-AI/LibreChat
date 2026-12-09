import { useMemo } from 'react';
import { useFormContext, useWatch } from 'react-hook-form';
import type { PromptValues } from './values';
import PromptVariables from '~/components/Prompts/display/PromptVariables';
import { Section } from '~/components/Workspace/Page/Section';
import { extractUniqueVariables } from '~/utils';
import { useLocalize } from '~/hooks';

/** What the prompt asks for when it is used, read from the text as it is typed. It is
 *  absent while the text has no variables, so the page keeps only what it has to show. */
export default function Variables({ text }: { text?: string }) {
  const localize = useLocalize();
  const { control } = useFormContext<PromptValues>();
  const watched = useWatch({ control, name: 'prompt' });
  const content = text ?? watched ?? '';
  const count = useMemo(() => extractUniqueVariables(content).length, [content]);
  if (count === 0) {
    return null;
  }
  return (
    <Section title={localize('com_ui_variables')}>
      <PromptVariables promptText={content} bare={true} />
    </Section>
  );
}
