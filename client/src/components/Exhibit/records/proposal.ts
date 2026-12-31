import { v4 } from 'uuid';
import { readArtifactRecordChange } from 'librechat-data-provider';
import type {
  TArtifactRecord,
  TArtifactRecordChange,
  TArtifactRecords,
} from 'librechat-data-provider';
import type { PageCall, PageReply } from '../live/desk';

export interface Proposal {
  change: TArtifactRecordChange;
  before?: TArtifactRecord;
  finish: (reply: PageReply) => void;
}

/** A script can propose one change. Only the person can submit it, in the host application. */
export function propose(
  { name, params }: PageCall,
  records: TArtifactRecords,
): Omit<Proposal, 'finish'> | undefined {
  const { id, revision, ...values } = params;
  if (name === 'add_record' && records.canAdd) {
    const change = readArtifactRecordChange({ action: 'add', id: v4(), values: params });
    return change && { change };
  }
  if (!records.canEdit || (name !== 'replace_record' && name !== 'remove_record')) {
    return;
  }
  const before = records.rows?.find((row) => row.id === id && row.revision === revision);
  if (!before) {
    return;
  }
  const change = readArtifactRecordChange(
    name === 'replace_record'
      ? { action: 'replace', id, revision, values }
      : { ...params, action: 'remove' },
  );
  return change && { before, change };
}
