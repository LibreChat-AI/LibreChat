import { Types } from 'mongoose';
import { logger } from '@librechat/data-schemas';
import {
  ResourceType,
  PrincipalType,
  AccessRoleIds,
  ListingErrorCodes,
} from 'librechat-data-provider';
import type { MarketplaceInstaller, InstallContext } from './types';
import type { PromptPayload } from '../kinds/prompt';
import type { PublishDeps } from '../publish';
import { inspectPromptContent } from '~/prompts/protection';
import { getSafeErrorMetadata } from '~/utils/errors';
import { assertHeld } from './types';

export interface PromptInstallDeps {
  getPromptGroup: (
    filter: { _id: string },
    readPrimary?: boolean,
  ) => Promise<{
    name?: string;
    command?: string;
    category?: string;
    numberOfGenerations?: number;
    productionId?: unknown;
    productionPrompt?: { prompt?: string; type?: string } | null;
    marketplace?: unknown;
  } | null>;
  getExistingPromptGroupIds: (ids: string[], readPrimary?: boolean) => Promise<string[]>;
  createPromptGroup: (data: {
    prompt: Record<string, unknown>;
    group: Record<string, unknown>;
    author: string;
    authorName: string;
  }) => Promise<unknown>;
  updatePromptGroup: (
    filter: Record<string, unknown>,
    data: Record<string, unknown>,
  ) => Promise<unknown>;
  savePrompt: (data: {
    prompt: Record<string, unknown>;
    author: string;
  }) => Promise<{ prompt: { _id: { toString(): string } } }>;
  makePromptProduction: (promptId: string) => Promise<unknown>;
  deletePromptGroup: (filter: { _id: string }) => Promise<unknown>;
  grantPermission: PublishDeps['grantPermission'];
  /** Called once a new production prompt is live, so caches of the group's old one can be cleared. */
  onPromoted?: (groupId: string) => Promise<unknown>;
  /** Called once a copy's group is deleted, so caches of its prompt can be cleared. */
  onRemoved?: (groupId: string) => Promise<unknown>;
}

/** Holds the version's prompt to the filters the prompt routes apply to a new or edited prompt. */
const blocked = ({ req, version }: InstallContext): boolean => {
  const { name, command, category, prompt } = version.payload as PromptPayload;
  return inspectPromptContent({ name, command, category, prompt }, req.config?.filters) != null;
};

/** A prompt install is a new prompt group the installer owns, the version's prompt in production. */
export function createPromptInstaller(deps: PromptInstallDeps): MarketplaceInstaller {
  type Group = Awaited<ReturnType<PromptInstallDeps['getPromptGroup']>>;

  /** Makes an existing copy this version: its production prompt (text and type), then name, category, command and usage count. */
  async function reconcile(group: NonNullable<Group>, context: InstallContext): Promise<void> {
    const { user, targetId, version } = context;
    const {
      name,
      command,
      category,
      prompt,
      type,
      numberOfGenerations = 0,
    } = version.payload as PromptPayload;
    if (
      !group.productionId ||
      group.productionPrompt?.prompt !== prompt ||
      (group.productionPrompt?.type ?? 'text') !== type
    ) {
      assertHeld(context);
      const { prompt: saved } = await deps.savePrompt({
        prompt: { groupId: targetId, prompt, type },
        author: user.id,
      });
      assertHeld(context);
      await deps.makePromptProduction(saved._id.toString());
      await deps
        .onPromoted?.(targetId)
        .catch((error) =>
          logger.warn(
            '[marketplace] linked prompt cache clear failed',
            getSafeErrorMetadata(error),
          ),
        );
    }
    if (
      group.name !== name ||
      group.category !== category ||
      group.command !== command ||
      (group.numberOfGenerations ?? 0) !== numberOfGenerations
    ) {
      assertHeld(context);
      await deps.updatePromptGroup(
        { _id: targetId },
        {
          $set: { name, category, numberOfGenerations, ...(command ? { command } : {}) },
          ...(command ? {} : { $unset: { command: '' } }),
        },
      );
    }
  }

  return {
    kind: 'prompt',
    resourceType: ResourceType.PROMPTGROUP,
    async exists({ targetId }) {
      return (await deps.getExistingPromptGroupIds([targetId], true)).length > 0;
    },
    async create(context) {
      if (blocked(context)) {
        return { ok: false, code: ListingErrorCodes.CONTENT_BLOCKED };
      }
      const { user, targetId, listingId, version } = context;
      const { name, command, category, prompt, type, numberOfGenerations } =
        version.payload as PromptPayload;
      const author = user.id;
      const group = await deps.getPromptGroup({ _id: targetId }, true);
      if (group) {
        /** A copy an earlier attempt left may hold another version; make it this one. */
        await reconcile(group, context);
      } else {
        assertHeld(context);
        await deps.createPromptGroup({
          prompt: { prompt, type },
          group: {
            _id: new Types.ObjectId(targetId),
            name,
            category,
            ...(numberOfGenerations ? { numberOfGenerations } : {}),
            ...(command ? { command } : {}),
          },
          author,
          authorName: user.name ?? 'Unknown',
        });
      }
      if (!group?.marketplace) {
        assertHeld(context);
        await deps.updatePromptGroup(
          { _id: targetId },
          { marketplace: { listingId: new Types.ObjectId(listingId), disabled: false } },
        );
      }
      assertHeld(context);
      await deps.grantPermission({
        principalType: PrincipalType.USER,
        principalId: author,
        resourceType: ResourceType.PROMPTGROUP,
        resourceId: targetId,
        accessRoleId: AccessRoleIds.PROMPTGROUP_OWNER,
        grantedBy: author,
      });
      return { ok: true };
    },
    async update(context) {
      if (blocked(context)) {
        return { ok: false, code: ListingErrorCodes.CONTENT_BLOCKED };
      }
      const group = await deps.getPromptGroup({ _id: context.targetId }, true);
      if (!group) {
        return { ok: false, code: ListingErrorCodes.NOT_FOUND };
      }
      await reconcile(group, context);
      return { ok: true };
    },
    async remove({ targetId }) {
      await deps.deletePromptGroup({ _id: targetId });
      await deps
        .onRemoved?.(targetId)
        .catch((error) =>
          logger.warn(
            '[marketplace] linked prompt cache clear failed',
            getSafeErrorMetadata(error),
          ),
        );
    },
    async existing(targetIds) {
      return new Set(await deps.getExistingPromptGroupIds(targetIds));
    },
  };
}
