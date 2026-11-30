import ErrorCard from '~/components/ui/ErrorCard';
import { useLocalize } from '~/hooks';

/** Shown above the page when a save did not land. The edits are still in the form, so it
 *  offers the same save again and a way to put the message away. */
export default function Failed({
  formId,
  onDismiss,
}: {
  /** The form whose save failed, so Try again submits it from outside the form. */
  formId: string;
  onDismiss: () => void;
}) {
  const localize = useLocalize();
  return (
    <div data-page-banner="">
      <ErrorCard
        message={localize('com_agents_editor_save_failed')}
        action={{ label: localize('com_ui_retry'), type: 'submit', form: formId }}
        onDismiss={onDismiss}
      />
    </div>
  );
}
