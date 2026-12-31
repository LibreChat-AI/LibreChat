import { EXHIBITS_CONFIG_KEY, exhibitsConfigSchema, PermissionBits } from 'librechat-data-provider';
import type {
  TArtifactRecordChange,
  TArtifactRecords,
  TArtifactRecord,
  TArtifactError,
  TExhibitsConfig,
} from 'librechat-data-provider';
import type { AllMethods, AppConfig, LeanArtifact } from '@librechat/data-schemas';
import type { RateLimitRequestHandler } from 'express-rate-limit';
import type { ArtifactCaller, ArtifactOutcome } from './outcome';
import type { LimiterDependencies } from '~/middleware/limiter';
import { createLimiter } from '~/middleware/limiter';
import { assertArtifactAllowed } from './filter';

type RecordRequest = { user?: { id?: string }; config?: AppConfig };

/** Saving a form has its own limit. Polling for changes spends none of it. */
export function createArtifactRecordLimiter(
  deps: Pick<LimiterDependencies, 'limiterCache' | 'removePorts'>,
): RateLimitRequestHandler {
  return createLimiter(deps, {
    namespace: 'artifact_record_user_limiter',
    window: 1,
    max: (req: RecordRequest) =>
      req.config?.[EXHIBITS_CONFIG_KEY]?.records?.maxPerMinute ??
      exhibitsConfigSchema.shape.records.parse({}).maxPerMinute,
    key: (req: RecordRequest) => req.user?.id,
    handler: async (_req, res) => {
      const body: TArtifactError = { error: { code: 'too_many_record_changes' } };
      res.status(429).json(body);
    },
  });
}

type Authorize = (
  caller: ArtifactCaller,
  id: string,
  operation: 'content',
) => Promise<ArtifactOutcome<{ artifact: LeanArtifact; permissions: number }>>;

interface RecordDeps {
  db: Pick<AllMethods, 'getArtifactRecords' | 'changeArtifactRecord'>;
  authorize: Authorize;
}

export interface ArtifactRecords {
  list: (
    caller: ArtifactCaller,
    id: string,
    version: number,
    since?: string,
  ) => Promise<ArtifactOutcome<TArtifactRecords>>;
  change: (
    caller: ArtifactCaller,
    id: string,
    version: number,
    change: TArtifactRecordChange,
  ) => Promise<ArtifactOutcome<null>>;
}

interface Access {
  target: { id: string; version: number };
  limits: TExhibitsConfig['records'];
  revision: string;
  canAdd: boolean;
  canEdit: boolean;
}

export function createArtifactRecords({ db, authorize }: RecordDeps): ArtifactRecords {
  /** A public link, a chat attachment and the right to administer artifacts confer no grant here. */
  async function open(
    caller: ArtifactCaller,
    id: string,
    version: number,
  ): Promise<ArtifactOutcome<Access>> {
    const limits = caller.config[EXHIBITS_CONFIG_KEY]?.records;
    if (!limits?.enabled) {
      return { ok: false, error: { code: 'records_disabled' } };
    }
    const access = await authorize(caller, id, 'content');
    if (!access.ok) {
      return access;
    }
    const { artifact, permissions } = access.value;
    if (
      !artifact.records ||
      !artifact.isLive ||
      artifact.archivedAt ||
      artifact.currentVersion !== version
    ) {
      return { ok: false, error: { code: 'not_found' } };
    }
    const canEdit = (permissions & PermissionBits.EDIT) !== 0;
    return {
      ok: true,
      value: {
        target: { id: artifact._id.toString(), version },
        limits,
        revision: artifact.recordRevision ?? 'empty',
        canEdit,
        canAdd: canEdit || (permissions & PermissionBits.CONTRIBUTE) !== 0,
      },
    };
  }

  return {
    async list(caller, id, version, since) {
      const access = await open(caller, id, version);
      if (!access.ok) {
        return access;
      }
      const { target, revision, canAdd, canEdit } = access.value;
      const summary = { revision, canAdd, canEdit };
      /** Always re-check the grant, even when a reader already has these rows. */
      if (since === summary.revision) {
        return { ok: true, value: summary };
      }
      const page = await db.getArtifactRecords(target);
      if (!page) {
        return { ok: false, error: { code: 'not_found' } };
      }
      const rows = page.rows.map(
        ({ id, revision, json }): TArtifactRecord => ({
          id,
          revision,
          values: JSON.parse(json),
        }),
      );
      return { ok: true, value: { ...summary, revision: page.revision, rows } };
    },
    async change(caller, id, version, change) {
      const access = await open(caller, id, version);
      if (!access.ok) {
        return access;
      }
      const { target, canAdd, canEdit, limits } = access.value;
      if (!(change.action === 'add' ? canAdd : canEdit)) {
        return { ok: false, error: { code: 'forbidden' } };
      }
      if (change.action !== 'remove') {
        if (Buffer.byteLength(JSON.stringify(change.values)) > limits.maxRowBytes) {
          return { ok: false, error: { code: 'record_too_large' } };
        }
        assertArtifactAllowed(caller.config.filters, {
          names: Object.keys(change.values),
          texts: Object.values(change.values).map(String),
        });
      }
      const status = await db.changeArtifactRecord(target, change, limits.maxRows);
      switch (status) {
        case 'saved':
          return { ok: true, value: null };
        case 'full':
          return { ok: false, error: { code: 'records_full' } };
        case 'conflict':
          return { ok: false, error: { code: 'record_conflict' } };
        case 'gone':
          return { ok: false, error: { code: 'not_found' } };
      }
    },
  };
}
