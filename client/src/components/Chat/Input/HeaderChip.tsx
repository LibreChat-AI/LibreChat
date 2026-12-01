import { X } from 'lucide-react';
import { Button } from '@librechat/client';
import type { ReactNode, Ref } from 'react';

export default function HeaderChip({
  icon,
  label,
  closeLabel,
  closeRef,
  disabled,
  onClose,
}: {
  icon: ReactNode;
  label: string;
  closeLabel: string;
  closeRef?: Ref<HTMLButtonElement>;
  disabled?: boolean;
  onClose: () => void;
}) {
  return (
    <div className="flex items-center gap-2 px-2 py-2 text-sm">
      <span className="flex size-5 shrink-0 items-center justify-center">{icon}</span>
      <span className="text-text-secondary line-clamp-3 flex-1 font-semibold">{label}</span>
      <Button
        ref={closeRef}
        type="button"
        variant="ghost"
        size="icon"
        className="size-6 shrink-0"
        aria-label={closeLabel}
        disabled={disabled}
        onClick={onClose}
      >
        <X aria-hidden="true" size={16} />
      </Button>
    </div>
  );
}
