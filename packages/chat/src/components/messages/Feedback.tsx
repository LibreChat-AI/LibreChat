import React, { memo, useRef, useState, useCallback, useEffect } from 'react';
import * as Ariakit from '@ariakit/react';
import { getTagByKey, getTagsForRating } from 'librechat-data-provider';
import {
  AlertCircle,
  PenTool,
  ImageOff,
  Ban,
  HelpCircle,
  CheckCircle,
  Lightbulb,
  Search,
  Check,
  PenLine,
  X,
} from 'lucide-react';
import {
  cn,
  Button,
  OGDialog,
  Textarea,
  useLocalize,
  ThumbUpIcon,
  OGDialogTitle,
  OGDialogHeader,
  ThumbDownIcon,
  OGDialogContent,
  dropdownItemSpacing,
} from '@librechat/client';
import type { TFeedback, TFeedbackTag, TFeedbackTagKey } from 'librechat-data-provider';
import type { NamedExoticComponent } from 'react';

import Flyout from './Flyout';

export type FeedbackHandler = (input: {
  feedback: TFeedback | undefined;
  onSettled?: (saved: boolean) => void;
}) => void;

interface FeedbackProps {
  handleFeedback: FeedbackHandler;
  feedback?: TFeedback;
  /** Accepted for the toolbar's sake; the rows draw the same on every message. */
  isLast?: boolean;
}

const ICONS = {
  AlertCircle,
  PenTool,
  ImageOff,
  Ban,
  HelpCircle,
  CheckCircle,
  Lightbulb,
  Search,
  ThumbsUp: ThumbUpIcon,
  ThumbsDown: ThumbDownIcon,
};

function FeedbackOptionButton({
  tag,
  checked = false,
  onClick,
}: {
  tag: TFeedbackTag;
  /** The tag the saved rating carries, marked in the rated row's panel. */
  checked?: boolean;
  onClick: (e: React.MouseEvent<HTMLElement>) => void;
}) {
  const localize = useLocalize();
  const menu = Ariakit.useMenuContext();
  const Icon = ICONS[tag.icon as keyof typeof ICONS] || AlertCircle;
  const label = localize(tag.label as Parameters<typeof localize>[0]);

  return (
    <Ariakit.MenuItem
      hideOnClick={false}
      className={cn(
        'text-text-primary focus:bg-surface-hover h-auto w-full justify-start text-start',
        dropdownItemSpacing,
      )}
      render={<Button variant="ghost" />}
      onClick={(e) => {
        onClick(e);
        menu?.hide();
      }}
    >
      <Icon size="1.1875rem" aria-hidden="true" />
      <span className="flex-1">{label}</span>
      {checked && <Check className="size-4 shrink-0" aria-hidden="true" />}
      {checked && (
        <Ariakit.VisuallyHidden>{` ${localize('com_a11y_selected')}`}</Ariakit.VisuallyHidden>
      )}
    </Ariakit.MenuItem>
  );
}

function RatingAction({ remove = false, onClick }: { remove?: boolean; onClick: () => void }) {
  const localize = useLocalize();
  const menu = Ariakit.useMenuContext();
  const label = localize(remove ? 'com_ui_feedback_remove_rating' : 'com_ui_feedback_add_details');
  const Icon = remove ? X : PenLine;
  return (
    <Ariakit.MenuItem
      hideOnClick={false}
      className={cn(
        'text-text-primary focus:bg-surface-hover h-auto w-full justify-start text-start',
        !remove && 'mt-1.5',
        dropdownItemSpacing,
      )}
      render={<Button variant="ghost" aria-label={label} />}
      onClick={(event) => {
        event.preventDefault();
        menu?.hide();
        onClick();
      }}
    >
      <Icon size="1.1875rem" aria-hidden="true" />
      <span>{label}</span>
    </Ariakit.MenuItem>
  );
}

const RATINGS = {
  thumbsUp: { label: 'com_ui_feedback_positive', Icon: ThumbUpIcon },
  thumbsDown: { label: 'com_ui_feedback_negative', Icon: ThumbDownIcon },
} as const;

function FeedbackButtons({
  onFeedback,
  onOther,
  triggerRef,
  returnRating,
}: {
  onFeedback: (fb: TFeedback | undefined) => void;
  onOther?: () => void;
  triggerRef: React.RefObject<HTMLButtonElement>;
  returnRating?: TFeedback['rating'];
}) {
  const localize = useLocalize();

  const handleOption = useCallback(
    (rating: TFeedback['rating'], tag: TFeedbackTag) => (e: React.MouseEvent<HTMLElement>) => {
      e.preventDefault();
      onFeedback({ rating, tag });
      if (tag.key === 'other') {
        onOther?.();
      }
    },
    [onFeedback, onOther],
  );

  return (
    <>
      {(['thumbsUp', 'thumbsDown'] as const).map((rating) => {
        const { label, Icon } = RATINGS[rating];
        return (
          <Flyout
            key={rating}
            label={localize(label)}
            icon={<Icon size="1.1875rem" />}
            triggerRef={returnRating === rating ? triggerRef : undefined}
            className="w-auto"
          >
            {getTagsForRating(rating).map((tag) => (
              <FeedbackOptionButton key={tag.key} tag={tag} onClick={handleOption(rating, tag)} />
            ))}
          </Flyout>
        );
      })}
    </>
  );
}

/** A loaded message carries its stored tag as a bare key; the panel and dialog need the tag itself. */
function resolveTag(feedback: TFeedback | undefined): TFeedback | undefined {
  const tag: TFeedbackTag | string | undefined = feedback?.tag;
  if (!feedback || typeof tag !== 'string') {
    return feedback;
  }
  return { ...feedback, tag: getTagByKey(tag as TFeedbackTagKey) };
}

function Feedback({ handleFeedback, feedback: initialFeedback }: FeedbackProps) {
  const localize = useLocalize();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const previousRating = useRef<TFeedback['rating'] | undefined>(initialFeedback?.rating);
  const [openDialog, setOpenDialog] = useState(false);
  const [draft, setDraft] = useState<string>();
  const [pending, setPending] = useState<{ feedback: TFeedback | undefined; saved: boolean }>();
  const stored = resolveTag(initialFeedback);
  const feedback = pending ? pending.feedback : stored;

  /** The mutation can finish before the cache reaches this row. Keep its focused
   *  button mounted until the saved choice is visible through props. */
  useEffect(() => {
    if (
      pending?.saved &&
      pending.feedback?.rating === stored?.rating &&
      pending.feedback?.tag?.key === stored?.tag?.key &&
      pending.feedback?.text === stored?.text
    ) {
      setPending(undefined);
    }
  }, [pending, stored]);

  const latest = useRef(0);
  const propagateMinimal = useCallback(
    (fb: TFeedback | undefined) => {
      const write = ++latest.current;
      setPending({ feedback: fb, saved: false });
      handleFeedback({
        feedback: fb,
        onSettled: (saved) => {
          if (write !== latest.current) {
            return;
          }
          if (saved) {
            setPending({ feedback: fb, saved });
            return;
          }
          setOpenDialog(false);
          setPending(undefined);
        },
      });
    },
    [handleFeedback],
  );

  const handleButtonFeedback = useCallback(
    (fb: TFeedback | undefined) => {
      setDraft(undefined);
      if (fb?.tag?.key === 'other') setOpenDialog(true);
      else {
        setOpenDialog(false);
        if (fb == null) previousRating.current = feedback?.rating;
        /** The pick closes its panel and the row becomes the rated one: focus follows it. */
        requestAnimationFrame(() => triggerRef.current?.focus());
      }
      propagateMinimal(fb);
    },
    [feedback?.rating, propagateMinimal],
  );

  const handleOtherOpen = useCallback(() => {
    setDraft(undefined);
    setOpenDialog(true);
  }, []);

  /** The tag save can return while the user is already typing a note. */
  const text = draft ?? feedback?.text ?? '';
  const handleDialogSave = useCallback(() => {
    if (!feedback || !text.trim()) {
      return;
    }
    propagateMinimal({ ...feedback, text });
    setOpenDialog(false);
    requestAnimationFrame(() => triggerRef.current?.focus());
  }, [feedback, text, propagateMinimal]);

  const clearRating = useCallback(() => handleButtonFeedback(undefined), [handleButtonFeedback]);

  /** A rated reply keeps one row, its rating's, whose panel changes the tag or adds a note. */
  const renderRatedRow = () => {
    if (!feedback) return null;
    const { label, Icon } = RATINGS[feedback.rating];
    return (
      <Flyout
        label={localize(label)}
        icon={<Icon size="1.1875rem" bold />}
        triggerRef={triggerRef}
        selected
        className="w-auto"
      >
        {getTagsForRating(feedback.rating).map((tag) => (
          <FeedbackOptionButton
            key={tag.key}
            tag={tag}
            checked={feedback.tag?.key === tag.key}
            onClick={(e) => {
              e.preventDefault();
              handleButtonFeedback({ ...feedback, tag });
            }}
          />
        ))}
        <RatingAction onClick={handleOtherOpen} />
        <RatingAction remove onClick={clearRating} />
      </Flyout>
    );
  };

  const tag = feedback?.tag;
  const TagIcon = feedback ? RATINGS[feedback.rating].Icon : null;

  return (
    <>
      {feedback ? (
        renderRatedRow()
      ) : (
        <FeedbackButtons
          onFeedback={handleButtonFeedback}
          onOther={handleOtherOpen}
          triggerRef={triggerRef}
          returnRating={previousRating.current}
        />
      )}
      <OGDialog open={openDialog} onOpenChange={setOpenDialog} triggerRef={triggerRef}>
        <OGDialogContent className="w-11/12 max-w-md">
          <OGDialogHeader>
            <OGDialogTitle>{localize('com_ui_feedback')}</OGDialogTitle>
          </OGDialogHeader>
          {tag && TagIcon && (
            <span className="bg-surface-secondary text-text-primary flex w-fit items-center gap-1.5 rounded-md px-2 py-1 text-xs">
              <TagIcon size="0.875rem" aria-hidden="true" />
              {localize(tag.label as Parameters<typeof localize>[0])}
            </span>
          )}
          <Textarea
            variant="note"
            value={text}
            onChange={(event) => setDraft(event.target.value)}
            rows={4}
            aria-label={localize('com_ui_feedback_add_details')}
            placeholder={localize('com_ui_feedback_add_details')}
            maxLength={500}
          />
          <div className="flex items-center justify-between gap-2">
            <Button variant="outline" onClick={clearRating}>
              {localize('com_ui_feedback_remove_rating')}
            </Button>
            <Button
              variant="submit"
              onClick={handleDialogSave}
              disabled={!feedback || !text.trim()}
            >
              {localize('com_ui_save')}
            </Button>
          </div>
        </OGDialogContent>
      </OGDialog>
    </>
  );
}

/** Memoized: a send re-renders every row's toolbar, and nothing here depends on it. */
const MemoFeedback: NamedExoticComponent<FeedbackProps> = memo(Feedback);

export default MemoFeedback;
