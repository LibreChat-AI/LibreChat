import { isFileDeleting } from '@librechat/data-schemas';
import type { FileMethods } from '@librechat/data-schemas';
import type { ScheduleWriteDeps } from './write';
import { SCHEDULE_FILE_HOLD } from './types';

/** The attachments of a schedule being written: whose they are, and that they are kept. */
export function createScheduleFiles({
  getFiles,
  extendFilesTTL,
}: Pick<FileMethods, 'getFiles' | 'extendFilesTTL'>): Pick<
  ScheduleWriteDeps,
  'filterOwnedFileIds' | 'markFilesUsed'
> {
  const owned = async (fileIds: string[], userId: string): Promise<string[]> => {
    const files = await getFiles({ file_id: { $in: fileIds }, user: userId }, null, {
      file_id: 1,
      storageOperations: 1,
    });
    return (files ?? []).filter((file) => !isFileDeleting(file)).map((file) => file.file_id);
  };

  /**
   * BOUNDED renewable hold (extendFilesTTL), not a permanent `$unset` of the upload TTL:
   * permanence made a schedule deleted before its first run, an edit that replaced file_ids,
   * or a failed creation leak the upload forever, since nothing ever restored an expiry. The
   * first fire that actually SENDS the file clears its TTL through the ordinary consumption
   * path; until then the hold is renewed at create/edit and each fire preflight, and lapses
   * when the schedule stops touching it. Files already made permanent by a real send are
   * skipped by construction. Idempotent, and never touches the usage counter (a retention is
   * not a consumption).
   *
   * Then VERIFY every requested file still exists: one can be deleted between the ownership
   * check and here, and a silent success would persist a schedule whose attachments the first
   * fire drops. Existence is the check, not the hold's modified-count, which reads 0 for an
   * already-permanent or already-held file.
   */
  const keep = async (fileIds: string[], userId: string): Promise<void> => {
    const unique = [...new Set(fileIds)];
    await extendFilesTTL(unique, SCHEDULE_FILE_HOLD, { user: userId });
    const present = (await owned(unique, userId)).length;
    if (present !== unique.length) {
      throw new Error(`attachment retention incomplete: ${present}/${unique.length} files exist`);
    }
  };

  return { filterOwnedFileIds: owned, markFilesUsed: keep };
}
