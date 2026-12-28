/** A linked account may have only a provider handle, without an avatar or a LibreChat user. */
export default function Initials({ name }: { name: string }) {
  return (
    <span
      className="bg-surface-tertiary text-text-secondary flex size-10 shrink-0 items-center justify-center rounded-full text-sm font-medium uppercase"
      aria-hidden="true"
    >
      {name.replace(/^[@#]/, '').slice(0, 2)}
    </span>
  );
}
