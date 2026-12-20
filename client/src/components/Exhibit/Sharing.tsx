import useLocalize from '~/hooks/useLocalize';
import PublicLink from './public/Section';

/** What the share dialog of an artifact says and offers beyond people and groups. */
export default function Sharing({ artifactId, shown }: { artifactId: string; shown: number }) {
  const localize = useLocalize();
  return (
    <>
      <p className="text-text-secondary text-sm">{localize('com_ui_exhibit_share_copies')}</p>
      <PublicLink artifactId={artifactId} shown={shown} />
    </>
  );
}
