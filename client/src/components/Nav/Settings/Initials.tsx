/** A linked account may have only a provider handle, without an avatar or a LibreChat user. */
export default function Initials({ name }: { name: string }) {
  return (
    <span
      className="bg-surface-tertiary text-text-secondary text-2xs flex size-6 shrink-0 items-center justify-center rounded-full font-medium uppercase"
      aria-hidden="true"
    >
      {name.replace(/^[@#]/, '').slice(0, 2)}
    </span>
  );
}
