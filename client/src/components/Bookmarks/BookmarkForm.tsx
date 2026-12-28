import React from 'react';
import { QueryKeys } from 'librechat-data-provider';
import { Controller, useForm } from 'react-hook-form';
import { useQueryClient } from '@tanstack/react-query';
import { Checkbox, FieldMessage, Label, TextareaAutosize, Input } from '@librechat/client';
import type { TConversationTag, TConversationTagRequest } from 'librechat-data-provider';
import { useBookmarkContext } from '~/Providers/BookmarkContext';
import { useConversationTagMutation } from '~/data-provider';
import { useLocalize } from '~/hooks';
import { logger } from '~/utils';

type TBookmarkFormProps = {
  tags?: string[];
  bookmark?: TConversationTag;
  conversationId?: string;
  formRef: React.RefObject<HTMLFormElement>;
  /** Whether the title holds something, so the dialog's Save waits for one. */
  onFilled?: (filled: boolean) => void;
  mutation: ReturnType<typeof useConversationTagMutation>;
};
const BookmarkForm = ({
  tags,
  bookmark,
  mutation,
  conversationId,
  formRef,
  onFilled,
}: TBookmarkFormProps) => {
  const localize = useLocalize();
  const queryClient = useQueryClient();
  const { bookmarks } = useBookmarkContext();

  const {
    register,
    handleSubmit,
    setValue,
    getValues,
    control,
    watch,
    formState: { errors },
  } = useForm<TConversationTagRequest>({
    mode: 'onBlur',
    reValidateMode: 'onChange',
    defaultValues: {
      tag: bookmark?.tag ?? '',
      description: bookmark?.description ?? '',
      conversationId: conversationId ?? '',
      addToConversation: conversationId != null && conversationId ? true : false,
    },
  });

  const filled = (watch('tag') ?? '').trim() !== '';
  React.useEffect(() => onFilled?.(filled), [filled, onFilled]);

  const [prevBookmark, setPrevBookmark] = React.useState(bookmark);

  /* A list reload hands over a new object for an unchanged bookmark: only a change to what the
   * fields were filled from replaces what was typed. */
  if (bookmark !== prevBookmark) {
    setPrevBookmark(bookmark);
    const changed =
      bookmark?.tag !== prevBookmark?.tag ||
      (bookmark?.description ?? '') !== (prevBookmark?.description ?? '');
    if (changed && bookmark?.tag != null && bookmark.tag !== '') {
      setValue('tag', bookmark.tag);
      setValue('description', bookmark.description ?? '');
    }
  }

  /** Every source that could already hold the title, checked before the request is sent. */
  const isTagTaken = (value: string) => {
    const allTags =
      queryClient.getQueryData<TConversationTag[]>([QueryKeys.conversationTags]) ?? [];

    return (
      (tags ?? []).includes(value) ||
      allTags.some((tag) => tag.tag === value) ||
      bookmarks.some((existing) => existing.tag === value)
    );
  };

  const onSubmit = (data: TConversationTagRequest) => {
    logger.log('tag_mutation', 'BookmarkForm - onSubmit: data', data);
    if (mutation.isLoading) {
      return;
    }
    if (data.tag === bookmark?.tag && data.description === bookmark?.description) {
      return;
    }

    mutation.mutate(data);
  };

  return (
    <form ref={formRef} aria-label="Bookmark form" method="POST" onSubmit={handleSubmit(onSubmit)}>
      <div className="space-y-4">
        {/* Tag name input */}
        <div className="space-y-2">
          <Label variant="field" htmlFor="bookmark-tag">
            {localize('com_ui_bookmarks_title')}
          </Label>
          <Input
            type="text"
            id="bookmark-tag"
            aria-label={localize('com_ui_bookmarks_title')}
            {...register('tag', {
              required: localize('com_ui_field_required'),
              maxLength: {
                value: 128,
                message: localize('com_ui_field_max_length', {
                  field: localize('com_ui_bookmarks_title'),
                  length: 128,
                }),
              },
              validate: (value) => {
                if (value == null || value === '' || value === bookmark?.tag) {
                  return true;
                }
                return !isTagTaken(value) || localize('com_ui_bookmarks_tag_exists');
              },
            })}
            className="w-full"
            aria-invalid={!!errors.tag}
            placeholder={localize('com_ui_enter_name')}
            aria-describedby="bookmark-tag-error"
          />
          <FieldMessage id="bookmark-tag-error" message={errors.tag?.message} />
        </div>

        {/* Description textarea */}
        <div className="space-y-2">
          <Label variant="field" id="bookmark-description-label" htmlFor="bookmark-description">
            {localize('com_ui_bookmarks_description')}
          </Label>
          <TextareaAutosize
            focusOutline="hidden"
            {...register('description', {
              maxLength: {
                value: 1048,
                message: localize('com_ui_field_max_length', {
                  field: localize('com_ui_bookmarks_description'),
                  length: 1048,
                }),
              },
            })}
            id="bookmark-description"
            disabled={false}
            placeholder={localize('com_ui_enter_description')}
            variant="field"
            className="min-h-[6.25rem] resize-none"
            aria-labelledby="bookmark-description-label"
            aria-invalid={!!errors.description}
            aria-describedby="bookmark-description-error"
          />
          <FieldMessage id="bookmark-description-error" message={errors.description?.message} />
        </div>

        {/* Add to conversation checkbox */}
        {conversationId != null && conversationId && (
          <div className="flex items-center gap-2">
            <Controller
              name="addToConversation"
              control={control}
              render={({ field }) => (
                <Checkbox
                  {...field}
                  checked={field.value}
                  onCheckedChange={field.onChange}
                  className="cursor-pointer"
                  value={field.value?.toString()}
                  aria-label={localize('com_ui_bookmarks_add_to_conversation')}
                />
              )}
            />
            <button
              type="button"
              aria-label={localize('com_ui_bookmarks_add_to_conversation')}
              className="text-text-primary cursor-pointer text-sm"
              onClick={() =>
                setValue('addToConversation', !(getValues('addToConversation') ?? false), {
                  shouldDirty: true,
                })
              }
            >
              {localize('com_ui_bookmarks_add_to_conversation')}
            </button>
          </div>
        )}
      </div>
    </form>
  );
};

export default BookmarkForm;
