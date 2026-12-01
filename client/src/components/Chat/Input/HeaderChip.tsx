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
    <div className="flex items-start gap-4 py-2.5 ps-3 pe-1.5 text-sm">
      <span className="flex h-6 w-6 shrink-0 items-center justify-center">{icon}</span>
      <span className="text-text-secondary line-clamp-3 flex-1 py-0.5 font-semibold">{label}</span>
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
