import { InfoHoverCard } from '@librechat/client';
import { TranslationKeys, useLocalize } from '~/hooks';

/** The info trigger beside a parameter's label that carries its description, shown on hover,
 *  focus, or tap, so the control itself stays free of popovers. */
export default function ParamInfo({
  description,
  descriptionCode = false,
}: {
  description?: string;
  descriptionCode?: boolean;
}) {
  const localize = useLocalize();
  if (!description) {
    return null;
  }
  const text = descriptionCode
    ? localize(description as TranslationKeys) || description
    : description;
  return <InfoHoverCard text={text} />;
}
