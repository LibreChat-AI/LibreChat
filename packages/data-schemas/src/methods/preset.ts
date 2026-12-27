import type { Model } from 'mongoose';
import logger from '~/config/winston';

interface IPreset {
  user?: string;
  presetId?: string;
  order?: number;
  defaultPreset?: boolean;
  tools?: (string | { pluginKey?: string })[];
  updatedAt?: Date;
  [key: string]: unknown;
}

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
      if (value === undefined) {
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

    if (defaultPreset) {
      update.defaultPreset = defaultPreset;
      update.order = 0;
      delete unset.defaultPreset;
      delete unset.order;
    } else if (defaultPreset === false) {
      delete update.defaultPreset;
      delete update.order;
      unset.defaultPreset = '';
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

    if (defaultPreset && saved?._id) {
      const demoteFilter: Record<string, unknown> = {
        user,
        defaultPreset: true,
        _id: { $ne: saved._id },
      };
      if (saved.updatedAt != null) {
        demoteFilter.$or = [
          { updatedAt: { $lt: saved.updatedAt } },
          { updatedAt: { $exists: false } },
          { updatedAt: null },
        ];
      }
      try {
        await Preset.updateMany(
          demoteFilter,
          { $unset: { defaultPreset: '', order: '' } },
          { timestamps: false },
        );
      } catch (error) {
        logger.error('[savePreset] Error demoting previous default presets', error);
      }
    }

    return saved;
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
