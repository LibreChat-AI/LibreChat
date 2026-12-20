import { ESide, InfoHoverCard, Label, Switch } from '@librechat/client';
import { useChatArtifactsQuery } from '~/data-provider/Exhibits';
import useLocalize from '~/hooks/useLocalize';

/**
 * Asks whether readers of a shared chat may open its artifacts. Off until someone turns it on.
 * Shows nothing for a chat without artifacts.
 */
export default function Include({
  conversationId,
  targetMessageId,
  isLinked,
  checked,
  onChange,
}: {
  conversationId: string;
  targetMessageId?: string;
  /** The chat has a link already, which changes only when it is updated. */
  isLinked: boolean;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  const localize = useLocalize();
  const { data } = useChatArtifactsQuery(conversationId, targetMessageId);
  if (!data?.shown) {
    return null;
  }
  const { shown, allowed } = data;
  const description = localize('com_ui_share_artifacts_description');
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between gap-4">
        <div className="flex min-w-0 items-center gap-2">
          <Label
            id="share-artifacts-label"
            htmlFor="share-artifacts-switch"
            className="cursor-pointer text-sm font-medium"
          >
            {localize('com_ui_share_artifacts', { 0: String(allowed) })}
          </Label>
          <InfoHoverCard
            side={ESide.Bottom}
            text={
              isLinked
                ? `${description} ${localize('com_ui_share_artifacts_update_note')}`
                : description
            }
          />
        </div>
        <Switch
          id="share-artifacts-switch"
          checked={checked && allowed > 0}
          disabled={allowed === 0}
          onCheckedChange={onChange}
          aria-labelledby="share-artifacts-label"
          aria-describedby={shown > allowed ? 'share-artifacts-closed' : undefined}
        />
      </div>
      {shown > allowed && (
        <p id="share-artifacts-closed" className="text-text-secondary text-xs">
          {localize('com_ui_share_artifacts_closed', { count: shown - allowed })}
        </p>
      )}
    </div>
  );
}
