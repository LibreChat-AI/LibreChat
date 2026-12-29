import type { Model } from 'mongoose';
import logger from '~/config/winston';

interface IPreset {
  user?: string;
  presetId?: string;
  order?: number;
  defaultPreset?: boolean;
  tools?: (string | { pluginKey?: string })[];
  updatedAt?: Date;
  promotedAt?: Date;
  [key: string]: unknown;
}

// Allow the first read plus four lost comparisons: two other writers can each
// invalidate a read by promoting and then demoting. Keep this database work
// bounded even under continuous edits, independent of request rate limits.
const MAX_DEMOTION_ATTEMPTS = 5;

const PROTECTED_UNSET_FIELDS = new Set([
  '_id',
  '__v',
  'user',
  'tenantId',
  'presetId',
  'endpoint',
  'defaultPreset',
  'order',
  'createdAt',
  'updatedAt',
]);

export function createPresetMethods(mongoose: typeof import('mongoose')): {
  getPresets: (
    user: string,
    filter?: Record<string, unknown>,
  ) => Promise<
    | (IPreset & {
        _id: import('mongoose').Types.ObjectId;
      } & {
        __v: number;
      })[]
    | {
        message: string;
      }
  >;
  savePreset: (
    user: string,
    {
      presetId,
      newPresetId,
      defaultPreset,
      ...preset
    }: {
      presetId?: string;
      newPresetId?: string;
      defaultPreset?: boolean;
      [key: string]: unknown;
    },
  ) => Promise<IPreset>;
  deletePresets: (
    user: string,
    filter?: Record<string, unknown>,
  ) => Promise<import('mongodb').DeleteResult>;
} {
  /**
   * Retrieves all presets for a user, sorted by order then updatedAt.
   */
  async function getPresets(
    user: string,
    filter: Record<string, unknown> = {},
  ): Promise<
    | (IPreset & {
        _id: import('mongoose').Types.ObjectId;
      } & {
        __v: number;
      })[]
    | {
        message: string;
      }
  > {
    try {
      const Preset = mongoose.models.Preset as Model<IPreset>;
      const presets = await Preset.find({ ...filter, user }).lean();
      const defaultValue = 10000;

      presets.sort((a, b) => {
        const orderA = a.order !== undefined ? a.order : defaultValue;
        const orderB = b.order !== undefined ? b.order : defaultValue;

        if (orderA !== orderB) {
          return orderA - orderB;
        }

        return new Date(b.updatedAt ?? 0).getTime() - new Date(a.updatedAt ?? 0).getTime();
      });

      return presets;
    } catch (error) {
      logger.error('[getPresets] Error getting presets', error);
      return { message: 'Error retrieving presets' };
    }
  }

  /**
   * Saves a preset. Handles default preset logic and tool normalization.
   */
  async function savePreset(
    user: string,
    {
      presetId,
      newPresetId,
      defaultPreset,
      ...preset
    }: {
      presetId?: string;
      newPresetId?: string;
      defaultPreset?: boolean;
      [key: string]: unknown;
    },
  ): Promise<IPreset> {
    const Preset = mongoose.models.Preset as Model<IPreset>;
    const setter: Record<string, unknown> = { $set: {} };
    const { user: _unusedUser, ...cleanPreset } = preset;
    const update: Record<string, unknown> = {};
    const unset: Record<string, string> = {};

    if (presetId !== undefined) {
      update.presetId = presetId;
    }

    for (const [key, value] of Object.entries(cleanPreset)) {
      if (value === undefined || key === 'promotedAt' || key.startsWith('promotedAt.')) {
        continue;
      }
      if (value === null) {
        if (!PROTECTED_UNSET_FIELDS.has(key) && !key.startsWith('$') && !key.includes('.')) {
          unset[key] = '';
        }
        continue;
      }
      update[key] = value;
    }

    if (preset.tools && Array.isArray(preset.tools)) {
      update.tools =
        (preset.tools as Array<string | { pluginKey?: string }>)
          .map((tool) => (typeof tool === 'object' && tool?.pluginKey ? tool.pluginKey : tool))
          .filter((toolName) => typeof toolName === 'string') ?? [];
    }
    if (newPresetId) {
      update.presetId = newPresetId;
    }

    // Edits and promotions from different servers must use the same clock.
    delete update.updatedAt;
    setter.$currentDate = defaultPreset
      ? { updatedAt: true, promotedAt: true }
      : { updatedAt: true };
    if (defaultPreset) {
      update.defaultPreset = defaultPreset;
      update.order = 0;
      delete unset.defaultPreset;
      delete unset.order;
    } else if (defaultPreset === false) {
      delete update.defaultPreset;
      delete update.order;
      unset.defaultPreset = '';
      unset.promotedAt = '';
      unset.order = '';
    }

    setter.$set = update;
    if (Object.keys(unset).length > 0) {
      setter.$unset = unset;
    }
    const saved = await Preset.findOneAndUpdate({ presetId, user }, setter, {
      returnDocument: 'after',
      upsert: true,
    });

    if (!defaultPreset || !saved?._id) {
      return saved;
    }

    // Re-read after a competing write. A tie can arrive after the other writer has
    // finished cleanup, so either request must be able to demote its own preset.
    for (let attempt = 0; attempt < MAX_DEMOTION_ATTEMPTS; attempt++) {
      const [winner, ...others] = await Preset.find({ user, defaultPreset: true })
        .read('primary')
        .sort({ promotedAt: -1, _id: -1 })
        .select('_id updatedAt promotedAt')
        .lean();
      if (!winner?._id.equals(saved._id)) {
        saved.set({ defaultPreset: undefined, order: undefined });
      }
      if (!winner?.promotedAt || !others.length) {
        return saved;
      }

      // During a rolling upgrade, an older server may still clear everything with
      // an earlier updatedAt. Protect the winner from its pending cleanup first.
      const latest = others.reduce(
        (time, row) => (row.updatedAt && row.updatedAt > time ? row.updatedAt : time),
        winner.updatedAt ?? winner.promotedAt,
      );
      if (!winner.updatedAt || latest > winner.updatedAt) {
        const protectedWinner = await Preset.updateOne(
          { user, _id: winner._id, defaultPreset: true, promotedAt: winner.promotedAt },
          { $max: { updatedAt: latest } },
          { timestamps: false },
        );
        if (!protectedWinner.matchedCount) {
          continue;
        }
      }

      const result = await Preset.updateMany(
        {
          user,
          defaultPreset: true,
          $or: others.map(({ _id, updatedAt, promotedAt }) => ({
            _id,
            updatedAt: updatedAt ?? null,
            promotedAt: promotedAt ?? null,
          })),
        },
        { $unset: { defaultPreset: '', order: '', promotedAt: '' } },
        { timestamps: false },
      );
      if (result.matchedCount === others.length) {
        return saved;
      }
    }

    throw new Error('Preset defaults kept changing during cleanup');
  }

  /**
   * Deletes presets matching the given filter for a user.
   */
  async function deletePresets(
    user: string,
    filter: Record<string, unknown> = {},
  ): Promise<import('mongodb').DeleteResult> {
    const Preset = mongoose.models.Preset as Model<IPreset>;
    const deleteCount = await Preset.deleteMany({ ...filter, user });
    return deleteCount;
  }

  return {
    getPresets,
    savePreset,
    deletePresets,
  };
}

export type PresetMethods = ReturnType<typeof createPresetMethods>;
