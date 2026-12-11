/** A recorded edit's heading: the agent's short name for the change when it gave one, with the
 *  date (and the detail, when there is one) under it; the date alone otherwise, as rows written
 *  before titles existed show it. The title is model-written, so it renders as plain text. */
export default function Stamp({
  title,
  when,
  at,
  detail,
}: {
  title?: string;
  /** The edit's time, written for the reader. */
  when: string;
  /** The same time as an ISO string, for the `time` element. */
  at: string;
  detail?: string;
}) {
  const time = <time dateTime={at}>{when}</time>;
  const under = title ? (
    <>
      {time}
      {detail && <span aria-hidden="true">{' · '}</span>}
      {detail}
    </>
  ) : (
    detail
  );
  return (
    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
      <span className="text-text-primary truncate text-sm font-medium">{title || time}</span>
      {under && <span className="text-text-secondary truncate text-xs">{under}</span>}
    </span>
  );
}
