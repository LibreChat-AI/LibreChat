/** A recorded edit's heading: the agent's short name for the change when it gave one, or else the
 *  kind of edit (`fallback`), as rows written before titles existed have none; the date, and the
 *  detail when it is not already the heading, sit under it. The title is model-written, so it
 *  renders as plain text. */
export default function Stamp({
  title,
  when,
  at,
  detail,
  fallback,
}: {
  title?: string;
  /** The edit's time, written for the reader. */
  when: string;
  /** The same time as an ISO string, for the `time` element. */
  at: string;
  detail?: string;
  /** The heading of an edit without a title. */
  fallback: string;
}) {
  const heading = title || fallback;
  const extra = detail && detail !== heading ? detail : undefined;
  return (
    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
      <span className="text-text-primary truncate text-sm font-medium">{heading}</span>
      <span className="text-text-secondary truncate text-xs">
        <time dateTime={at}>{when}</time>
        {extra && <span aria-hidden="true">{' · '}</span>}
        {extra}
      </span>
    </span>
  );
}
