import type { ComponentType } from 'react';

/** The provider's tile beside the title of its dialog. */
export default function Mark({ icon: Icon }: { icon: ComponentType }) {
  return (
    <span
      aria-hidden="true"
      className="border-border-light bg-surface-primary text-text-primary flex size-8 shrink-0 items-center justify-center rounded-lg border [&_svg]:size-4"
    >
      <Icon />
    </span>
  );
}
