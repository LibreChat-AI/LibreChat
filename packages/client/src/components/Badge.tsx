import { X, Plus } from 'lucide';
import type { ButtonHTMLAttributes, HTMLAttributes, JSX } from 'react';
import type { LucideIcon } from 'lucide-react';
import type React from 'react';
import { MorphIcon } from './MorphIcon';
import { cn } from '~/utils';

interface BadgeProps
  extends Omit<
    ButtonHTMLAttributes<HTMLButtonElement>,
    'onAnimationStart' | 'onDragStart' | 'onDragEnd' | 'onDrag'
  > {
  icon?: LucideIcon;
  label: string;
  id?: string;
  isActive?: boolean;
  isEditing?: boolean;
  isDragging?: boolean;
  isAvailable: boolean;
  isInChat?: boolean;
  onBadgeAction?: () => void;
  onToggle?: () => void;
}

export default function Badge({
  icon: Icon,
  label,
  id,
  isActive = false,
  isEditing = false,
  isDragging = false,
  isAvailable = true,
  isInChat = false,
  onBadgeAction,
  onToggle,
  className,
  ...props
}: BadgeProps): JSX.Element {
  const isMoveable = isEditing && isAvailable;
  const isDisabled = id === '1' && isInChat;

  const handleClick: React.MouseEventHandler<HTMLElement> = (e) => {
    if (isDisabled) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }

    if (!isEditing && onToggle) {
      e.preventDefault();
      e.stopPropagation();
      onToggle();
    }
  };

  const { type: buttonType, onClick: customOnClick, ...buttonProps } = props;
  const isInteractiveDisabled = isDisabled || Boolean(buttonProps.disabled);
  const handleRootClick: React.MouseEventHandler<HTMLElement> = customOnClick
    ? (event) => customOnClick(event as React.MouseEvent<HTMLButtonElement>)
    : handleClick;
  const badgeClassName = cn(
    'group relative inline-flex items-center gap-1.5 rounded-full px-4 py-1.5',
    'border border-border-medium text-sm font-medium',
    'transition-[scale,color,background-color] duration-150 ease-out motion-reduce:transition-none',
    'focus-visible:ring-focus-control focus-visible:ring-2 focus-visible:outline-hidden',
    'size-9 p-2',
    /** A resting badge takes the badge label ink; a hovered or selected one moves to the primary
     *  ink, which holds AA on the hover and active fills where a muted label may not. */
    isActive
      ? 'bg-surface-active text-text-primary shadow-md'
      : 'bg-surface-chat text-badge-label shadow-xs hover:bg-surface-hover hover:text-text-primary hover:shadow-md',
    !isInteractiveDisabled &&
      !isDragging &&
      !isEditing &&
      'active:shadow-inner motion-safe:active:scale-[0.97]',
    isDragging &&
      'shadow-(--theme-elevation-drag) hover:shadow-(--theme-elevation-drag) motion-safe:scale-110',
    isMoveable && 'cursor-move',
    isDisabled && 'cursor-not-allowed opacity-50 hover:shadow-xs',
    /** A disabled badge keeps its resting ink on hover; a selected one already rests in the
     *  primary ink. */
    isDisabled && !isActive && 'hover:text-badge-label',
    className,
  );
  const badgeContent = (
    <>
      {Icon && <Icon className={cn('relative h-5 w-5', !label && 'mx-auto')} aria-hidden="true" />}
      <span className="relative hidden">{label}</span>

      {isEditing && !isDragging && (
        <button
          type="button"
          className="bg-surface-secondary-alt text-text-primary focus-visible:ring-focus-control motion-safe:animate-in motion-safe:fade-in-0 motion-safe:zoom-in-95 absolute -inset-e-1 -top-1 flex h-6 w-6 items-center justify-center rounded-full shadow-xs transition-transform duration-150 ease-out focus-visible:ring-2 focus-visible:outline-hidden motion-safe:active:scale-[0.95] motion-reduce:animate-none motion-reduce:transition-none"
          aria-label={isAvailable ? `Remove ${label}` : `Restore ${label}`}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            onBadgeAction?.();
          }}
        >
          <MorphIcon icon={isAvailable ? X : Plus} className="h-3 w-3" />
        </button>
      )}
    </>
  );

  if (isEditing) {
    return (
      <div
        {...(buttonProps as HTMLAttributes<HTMLDivElement>)}
        onClick={handleRootClick}
        className={badgeClassName}
      >
        {badgeContent}
      </div>
    );
  }

  return (
    <button
      type={buttonType ?? 'button'}
      onClick={handleRootClick}
      className={badgeClassName}
      {...buttonProps}
    >
      {badgeContent}
    </button>
  );
}
