import React, { memo, useRef, useState, useCallback, useMemo, useEffect } from 'react';
import * as Ariakit from '@ariakit/react';
import { getTagsForRating, isOtherFeedback, resolveFeedbackTag } from 'librechat-data-provider';
import {
  AlertCircle,
  PenTool,
  ImageOff,
  Ban,
  HelpCircle,
  CheckCircle,
  Lightbulb,
  Search,
} from 'lucide-react';
import {
  cn,
  Button,
  OGDialog,
  Textarea,
  useLocalize,
  ThumbUpIcon,
  OGDialogTitle,
  ThumbDownIcon,
  OGDialogContent,
  dropdownItemSpacing,
} from '@librechat/client';
import type { TFeedback, TFeedbackTag } from 'librechat-data-provider';
import type { NamedExoticComponent } from 'react';
import { useMessagePartsHost } from '../../react/host';
import ActionButton from './ActionButton';
import Flyout from './Flyout';

export type FeedbackHandler = (
  input: { feedback: TFeedback | undefined },
  events?: { onFailed: (saved?: TFeedback) => void },
) => void;

interface FeedbackProps {
  handleFeedback: FeedbackHandler;
  feedback?: TFeedback;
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
  onClick,
}: {
  tag: TFeedbackTag;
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
      render={<Button variant="ghost" aria-label={label} />}
      onClick={(e) => {
        onClick(e);
        menu?.hide();
      }}
    >
      <Icon size="1.1875rem" aria-hidden="true" />
      <span>{label}</span>
    </Ariakit.MenuItem>
  );
}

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
  const positiveTags = useMemo(() => getTagsForRating('thumbsUp'), []);
  const negativeTags = useMemo(() => getTagsForRating('thumbsDown'), []);

  const handleOption = useCallback(
    (rating: TFeedback['rating'], tag: TFeedbackTag) => (e: React.MouseEvent<HTMLElement>) => {
      e.preventDefault();
      onFeedback({ rating, tag });
      if (isOtherFeedback(tag.key)) {
        onOther?.();
      }
    },
    [onFeedback, onOther],
  );

  return (
    <>
      <Flyout
        label={localize('com_ui_feedback_positive')}
        icon={<ThumbUpIcon size="1.1875rem" />}
        triggerRef={returnRating === 'thumbsUp' ? triggerRef : undefined}
        className="w-auto"
      >
        {positiveTags.map((tag) => (
          <FeedbackOptionButton key={tag.key} tag={tag} onClick={handleOption('thumbsUp', tag)} />
        ))}
      </Flyout>
      <Flyout
        label={localize('com_ui_feedback_negative')}
        icon={<ThumbDownIcon size="1.1875rem" />}
        triggerRef={returnRating === 'thumbsDown' ? triggerRef : undefined}
        className="w-auto"
      >
        {negativeTags.map((tag) => (
          <FeedbackOptionButton key={tag.key} tag={tag} onClick={handleOption('thumbsDown', tag)} />
        ))}
      </Flyout>
    </>
  );
}

function Feedback({ isLast = false, handleFeedback, feedback: initialFeedback }: FeedbackProps) {
  const localize = useLocalize();
  const showToast = useMessagePartsHost().useToast();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const previousRating = useRef<TFeedback['rating'] | undefined>(initialFeedback?.rating);
  const [openDialog, setOpenDialog] = useState(false);
  const stored = useMemo(
    () => initialFeedback && { ...initialFeedback, tag: resolveFeedbackTag(initialFeedback.tag) },
    [initialFeedback],
  );
  const [feedback, setFeedback] = useState(stored);
  const [draft, setDraft] = useState('');
  const commented = useRef<TFeedback | null>(null);

  useEffect(() => {
    setFeedback(stored);
  }, [stored]);

  const events = useMemo(
    () => ({
      onFailed: (saved?: TFeedback) => {
        setFeedback(saved);
        showToast({ message: localize('com_ui_feedback_save_failed'), status: 'error' });
      },
    }),
    [localize, showToast],
  );

  const propagateMinimal = useCallback(
    (fb: TFeedback | undefined) => {
      setFeedback(fb);
      handleFeedback({ feedback: fb }, events);
    },
    [events, handleFeedback],
  );

  const handleButtonFeedback = useCallback(
    (fb: TFeedback | undefined) => {
      if (isOtherFeedback(fb?.tag?.key)) {
        commented.current = fb ?? null;
        setDraft('');
        setOpenDialog(true);
      } else {
        setOpenDialog(false);
        if (fb == null) previousRating.current = feedback?.rating;
        /** The pick closes its panel and the row becomes the rated one: focus follows it. */
        requestAnimationFrame(() => triggerRef.current?.focus());
      }
      propagateMinimal(fb);
    },
    [feedback?.rating, propagateMinimal],
  );

  const handleOtherOpen = useCallback(() => setOpenDialog(true), []);

  const handleTextChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    setDraft(e.target.value);
  };

  const handleDialogSave = useCallback(() => {
    const rated = commented.current;
    if (!rated || !draft.trim()) {
      return;
    }
    propagateMinimal({ ...rated, text: draft });
    setOpenDialog(false);
    requestAnimationFrame(() => triggerRef.current?.focus());
  }, [draft, propagateMinimal]);

  const handleDialogClear = useCallback(() => {
    previousRating.current = feedback?.rating;
    setFeedback(undefined);
    handleFeedback({ feedback: undefined }, events);
    setOpenDialog(false);
    requestAnimationFrame(() => triggerRef.current?.focus());
  }, [events, feedback?.rating, handleFeedback]);

  const renderSingleFeedbackButton = () => {
    if (!feedback) return null;
    const isThumbsUp = feedback.rating === 'thumbsUp';
    const Icon = isThumbsUp ? ThumbUpIcon : ThumbDownIcon;
    const label = isThumbsUp
      ? localize('com_ui_feedback_positive')
      : localize('com_ui_feedback_negative');
    return (
      <ActionButton
        ref={triggerRef}
        variant={isLast ? 'message-hover' : 'message-hover-reveal'}
        data-hover-active
        onClick={() => {
          if (isThumbsUp && !isOtherFeedback(feedback.tag?.key)) {
            handleButtonFeedback(undefined);
          } else {
            commented.current = feedback;
            setDraft(feedback.text ?? '');
            setOpenDialog(true);
          }
        }}
        aria-label={label}
        aria-pressed="true"
      >
        <Icon size="1.1875rem" bold />
      </ActionButton>
    );
  };

  return (
    <>
      {feedback ? (
        renderSingleFeedbackButton()
      ) : (
        <FeedbackButtons
          onFeedback={handleButtonFeedback}
          onOther={handleOtherOpen}
          triggerRef={triggerRef}
          returnRating={previousRating.current}
        />
      )}
      <OGDialog open={openDialog} onOpenChange={setOpenDialog} triggerRef={triggerRef}>
        <OGDialogContent className="w-11/12 max-w-lg">
          <OGDialogTitle className="text-lg leading-6 font-semibold">
            {localize('com_ui_feedback_more_information')}
          </OGDialogTitle>
          <Textarea
            variant="note"
            value={draft}
            onChange={handleTextChange}
            rows={4}
            placeholder={localize('com_ui_feedback_placeholder')}
            maxLength={500}
          />
          <div className="mt-4 flex items-end justify-end gap-2">
            <Button variant="destructive" onClick={handleDialogClear}>
              {localize('com_ui_delete')}
            </Button>
            <Button variant="submit" onClick={handleDialogSave} disabled={!draft.trim()}>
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
