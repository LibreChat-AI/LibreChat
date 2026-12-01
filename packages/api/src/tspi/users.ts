/**
 * TSPI admin Users page: every chat account with its TSPI Brain record, and the edits a chat
 * ADMIN may make to both (name, chat admin, TSPI role and clinic; Brain status, platform roles,
 * clinic memberships and capabilities, licence verification), plus activate, deactivate and
 * delete.
 *
 * The chat is the source for accounts; the Brain is the source for what each account may do in
 * TSPI. Brain calls are server to server with the provisioning key and carry the acting admin's
 * chat id, so the Brain's audit trail records who changed what.
 */
import { z } from 'zod';
import { logger } from '@librechat/data-schemas';
import { SystemRoles, tspiRoleSchema } from 'librechat-data-provider';
import type {
  TTspiAdminUser,
  TTspiBrainStatus,
  TTspiClinicRole,
  TTspiAdminUserMutation,
  TTspiAdminUsersResponse,
} from 'librechat-data-provider';
import type { Response } from 'express';
import type {
  BrainAdminUser,
  BrainAdminPatch,
  BrainAdminDirectory,
  BrainProvisioningConfig,
} from './brainProvisioning';
import type { ServerRequest } from '~/types/http';
import {
  provisionBrainUser,
  patchBrainAdminUser,
  listBrainAdminUsers,
  BrainProvisioningError,
} from './brainProvisioning';

/** A chat account as the Users page needs it; plain data, no database types. */
export interface TspiChatAccount {
  id: string;
  name?: string | null;
  username?: string | null;
  email?: string | null;
  avatar?: string | null;
  provider?: string | null;
  role?: string | null;
  openidId?: string | null;
  tspiRole?: string | null;
  tspiClinicId?: string | null;
  emailVerified?: boolean | null;
  twoFactorEnabled?: boolean | null;
  suspendedAt?: Date | string | null;
  createdAt?: Date | string | null;
}

/** `null` clears the field. */
export interface TspiChatAccountChange {
  name?: string;
  role?: string;
  tspiRole?: string | null;
  tspiClinicId?: string | null;
  suspendedAt?: Date | null;
}

export interface TspiUsersDeps {
  listAccounts: () => Promise<TspiChatAccount[]>;
  getAccount: (id: string) => Promise<TspiChatAccount | null>;
  updateAccount: (id: string, change: TspiChatAccountChange) => Promise<void>;
  /** Accounts with the chat ADMIN role that are not deactivated. */
  countActiveAdmins: () => Promise<number>;
  /** Ends every session (refresh token) of the account. */
  endSessions: (id: string) => Promise<void>;
  /** Deletes the account and all its chat data. */
  deleteAccount: (id: string) => Promise<void>;
  brain: BrainProvisioningConfig | null;
}

const statusSchema = z.enum(['active', 'suspended', 'revoked']);
const clinicRoleSchema = z.enum(['clinic_admin', 'doctor', 'clinic_staff']);

const updateSchema = z
  .object({
    chat: z
      .object({
        name: z.string().trim().min(1).max(200).optional(),
        chatAdmin: z.boolean().optional(),
        tspiRole: tspiRoleSchema.nullable().optional(),
        tspiClinicId: z.string().trim().max(200).nullable().optional(),
      })
      .strict()
      .optional(),
    brain: z
      .object({
        platformRoles: z.array(z.string().min(1).max(40)).max(10).optional(),
        memberships: z
          .array(
            z
              .object({
                clinicCode: z.string().trim().min(2).max(32),
                role: clinicRoleSchema,
                capabilities: z.array(z.string().min(1).max(40)).max(20),
                status: statusSchema,
              })
              .strict(),
          )
          .max(50)
          .optional(),
        licenseVerified: z.boolean().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

type UpdateBody = z.infer<typeof updateSchema>;

class TspiUsersError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const isAdmin = (account: TspiChatAccount) => account.role === SystemRoles.ADMIN;
const isSuspended = (account: TspiChatAccount) => account.suspendedAt != null;
const iso = (value: Date | string | null | undefined) =>
  value == null ? null : new Date(value).toISOString();

function toBrainUser(user: BrainAdminUser | undefined): TTspiAdminUser['brain'] {
  if (!user) {
    return null;
  }
  return {
    id: user.id,
    status: user.status,
    platformRoles: user.platform_roles,
    memberships: user.memberships.map((m) => ({
      clinicId: m.clinic_id,
      clinicCode: m.clinic_code,
      clinicName: m.clinic_name,
      role: m.role,
      capabilities: m.capabilities,
      status: m.status,
    })),
    doctor: user.doctor && {
      licenseNumber: user.doctor.license_number,
      licenseAuthority: user.doctor.license_authority,
      licenseCountry: user.doctor.license_country,
      licenseVerified: user.doctor.license_verified,
      licenseVerifiedAt: user.doctor.license_verified_at,
    },
  };
}

export function toTspiAdminUser(
  account: TspiChatAccount,
  brainUser: BrainAdminUser | undefined,
): TTspiAdminUser {
  const role = tspiRoleSchema.safeParse(account.tspiRole);
  return {
    id: account.id,
    name: account.name ?? '',
    username: account.username ?? '',
    email: account.email ?? '',
    avatar: account.avatar ?? '',
    provider: account.provider ?? 'local',
    chatAdmin: isAdmin(account),
    tspiRole: role.success ? role.data : null,
    tspiClinicId: account.tspiClinicId?.trim() || null,
    emailVerified: account.emailVerified === true,
    twoFactorEnabled: account.twoFactorEnabled === true,
    suspended: isSuspended(account),
    suspendedAt: iso(account.suspendedAt),
    createdAt: iso(account.createdAt),
    brain: toBrainUser(brainUser),
  };
}

function brainByChatId(directory: BrainAdminDirectory | null): Map<string, BrainAdminUser> {
  const map = new Map<string, BrainAdminUser>();
  for (const user of directory?.users ?? []) {
    for (const chatId of user.chat_user_ids) {
      map.set(chatId, user);
    }
  }
  return map;
}

function brainErrorMessage(error: unknown): string {
  if (error instanceof BrainProvisioningError) {
    return error.message;
  }
  return 'The TSPI Brain could not be reached.';
}

function callerId(req: ServerRequest): string {
  return req.user?._id?.toString() ?? req.user?.id ?? '';
}

function paramId(req: ServerRequest): string {
  const params = req.params as { id?: string } | undefined;
  return params?.id ?? '';
}

function sendError(res: Response, error: unknown, context: string) {
  if (error instanceof TspiUsersError) {
    return res.status(error.status).json({ error: error.code, message: error.message });
  }
  logger.error(`[tspiUsers] ${context}`, error);
  return res.status(500).json({ error: 'internal', message: 'Something went wrong.' });
}

/** An Express handler for one of the admin users routes. */
export type TspiUsersHandler = (req: ServerRequest, res: Response) => Promise<Response>;

export interface TspiUsersHandlers {
  list: TspiUsersHandler;
  update: TspiUsersHandler;
  activate: TspiUsersHandler;
  deactivate: TspiUsersHandler;
  remove: TspiUsersHandler;
}

export function createTspiUsersHandlers(deps: TspiUsersDeps): TspiUsersHandlers {
  const { brain } = deps;

  async function loadAccount(id: string): Promise<TspiChatAccount> {
    const account = /^[a-f0-9]{24}$/i.test(id) ? await deps.getAccount(id) : null;
    if (!account) {
      throw new TspiUsersError(404, 'not_found', 'No such user.');
    }
    return account;
  }

  /** Refuse changes that would lock the caller out or leave no active admin. */
  async function guardAdminLoss(req: ServerRequest, account: TspiChatAccount, action: string) {
    if (account.id === callerId(req)) {
      throw new TspiUsersError(403, 'self', `You cannot ${action} your own account.`);
    }
    if (isAdmin(account) && !isSuspended(account) && (await deps.countActiveAdmins()) <= 1) {
      throw new TspiUsersError(400, 'last_admin', `You cannot ${action} the last active admin.`);
    }
  }

  async function brainUserFor(id: string): Promise<BrainAdminUser | undefined> {
    if (!brain) {
      return undefined;
    }
    return brainByChatId(await listBrainAdminUsers(brain)).get(id);
  }

  /** Brain PATCH; when the account has no Brain user yet, provision it first and retry. */
  async function patchBrain(account: TspiChatAccount, patch: BrainAdminPatch) {
    if (!brain) {
      return;
    }
    try {
      await patchBrainAdminUser(account.id, patch, brain);
    } catch (error) {
      if (!(error instanceof BrainProvisioningError) || error.status !== 404) {
        throw error;
      }
      await provisionBrainUser(account, {}, brain);
      await patchBrainAdminUser(account.id, patch, brain);
    }
  }

  async function respondWithUser(
    res: Response,
    id: string,
    brainError: string | null,
  ): Promise<Response> {
    const account = await loadAccount(id);
    let brainUser: BrainAdminUser | undefined;
    let error = brainError;
    try {
      brainUser = await brainUserFor(id);
    } catch (fetchError) {
      error ??= brainErrorMessage(fetchError);
    }
    const body: TTspiAdminUserMutation = {
      user: toTspiAdminUser(account, brainUser),
      brainError: error,
    };
    return res.status(200).json(body);
  }

  async function list(_req: ServerRequest, res: Response) {
    try {
      const [accounts, directory] = await Promise.all([
        deps.listAccounts(),
        brain
          ? listBrainAdminUsers(brain).then(
              (value) => ({ value, error: null }),
              (error: unknown) => ({ value: null, error: brainErrorMessage(error) }),
            )
          : Promise.resolve({ value: null, error: null }),
      ]);
      const byChatId = brainByChatId(directory.value);
      const vocabulary = directory.value?.vocabulary;
      const body: TTspiAdminUsersResponse = {
        users: accounts.map((account) => toTspiAdminUser(account, byChatId.get(account.id))),
        clinics: (directory.value?.clinics ?? []).map((c) => ({
          code: c.code,
          name: c.name,
          status: c.status,
          legacyRef: c.legacy_ref,
        })),
        vocabulary: vocabulary
          ? {
              platformRoles: vocabulary.platform_roles,
              clinicRoles: vocabulary.clinic_roles,
              capabilities: vocabulary.capabilities,
              defaultCapabilities: vocabulary.default_capabilities,
            }
          : null,
        brain: { connected: brain != null && directory.error == null, error: directory.error },
      };
      return res.status(200).json(body);
    } catch (error) {
      return sendError(res, error, 'list');
    }
  }

  function chatChange(account: TspiChatAccount, chat: UpdateBody['chat']): TspiChatAccountChange {
    const change: TspiChatAccountChange = {};
    if (chat?.name !== undefined) {
      change.name = chat.name;
    }
    if (chat?.chatAdmin !== undefined && chat.chatAdmin !== isAdmin(account)) {
      change.role = chat.chatAdmin ? SystemRoles.ADMIN : SystemRoles.USER;
    }
    if (chat?.tspiRole !== undefined && chat.tspiRole !== (account.tspiRole ?? null)) {
      change.tspiRole = chat.tspiRole;
    }
    const clinic = chat?.tspiClinicId === undefined ? undefined : chat.tspiClinicId || null;
    if (clinic !== undefined && clinic !== (account.tspiClinicId?.trim() || null)) {
      change.tspiClinicId = clinic;
    }
    return change;
  }

  function brainPatch(
    actor: string,
    body: NonNullable<UpdateBody['brain']>,
  ): BrainAdminPatch | null {
    const patch: BrainAdminPatch = { actor_chat_user_id: actor };
    if (body.platformRoles) {
      patch.platform_roles = body.platformRoles;
    }
    if (body.memberships) {
      patch.memberships = body.memberships.map((m) => ({
        clinic_code: m.clinicCode,
        role: m.role as TTspiClinicRole,
        capabilities: m.capabilities,
        status: m.status as TTspiBrainStatus,
      }));
    }
    if (body.licenseVerified !== undefined) {
      patch.license_verified = body.licenseVerified;
    }
    return Object.keys(patch).length > 1 ? patch : null;
  }

  async function update(req: ServerRequest, res: Response) {
    try {
      const parsed = updateSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        throw new TspiUsersError(400, 'invalid', parsed.error.issues[0]?.message ?? 'Invalid.');
      }
      const account = await loadAccount(paramId(req));
      const change = chatChange(account, parsed.data.chat);
      if (change.role === SystemRoles.USER) {
        await guardAdminLoss(req, account, 'remove admin from');
      }
      const roleChanged = 'tspiRole' in change || 'tspiClinicId' in change;
      const brainEdits = parsed.data.brain ? brainPatch(callerId(req), parsed.data.brain) : null;
      if (brainEdits && !brain) {
        throw new TspiUsersError(503, 'brain_unavailable', 'The TSPI Brain is not connected.');
      }

      if (Object.keys(change).length > 0) {
        await deps.updateAccount(account.id, change);
      }

      let brainError: string | null = null;
      if (brain && (roleChanged || brainEdits)) {
        try {
          const fresh = await loadAccount(account.id);
          /** The template first, then the admin's final picture on top of it (what the
           * dialog showed is what is saved). */
          if (roleChanged) {
            await provisionBrainUser(fresh, {}, brain);
          }
          if (brainEdits) {
            await patchBrain(fresh, brainEdits);
          }
        } catch (error) {
          brainError = brainErrorMessage(error);
          logger.warn(`[tspiUsers] Brain update failed for ${account.id}: ${brainError}`);
        }
      }
      logger.info(
        `[tspiUsers] ${callerId(req)} updated ${account.id}: ${JSON.stringify({
          chat: change,
          brain: brainEdits ? Object.keys(brainEdits) : [],
        })}`,
      );
      return await respondWithUser(res, account.id, brainError);
    } catch (error) {
      return sendError(res, error, 'update');
    }
  }

  function setActive(active: boolean) {
    return async (req: ServerRequest, res: Response) => {
      try {
        const account = await loadAccount(paramId(req));
        if (!active) {
          await guardAdminLoss(req, account, 'deactivate');
        }
        await deps.updateAccount(account.id, { suspendedAt: active ? null : new Date() });
        if (!active) {
          await deps.endSessions(account.id);
        }
        let brainError: string | null = null;
        if (brain) {
          try {
            await patchBrainAdminUser(
              account.id,
              { actor_chat_user_id: callerId(req), status: active ? 'active' : 'suspended' },
              brain,
            );
          } catch (error) {
            const notInBrain = error instanceof BrainProvisioningError && error.status === 404;
            brainError = notInBrain ? null : brainErrorMessage(error);
          }
        }
        logger.info(
          `[tspiUsers] ${callerId(req)} ${active ? 'activated' : 'deactivated'} ${account.id}`,
        );
        return await respondWithUser(res, account.id, brainError);
      } catch (error) {
        return sendError(res, error, active ? 'activate' : 'deactivate');
      }
    };
  }

  async function remove(req: ServerRequest, res: Response) {
    try {
      const account = await loadAccount(paramId(req));
      await guardAdminLoss(req, account, 'delete');
      if (brain) {
        try {
          await patchBrainAdminUser(
            account.id,
            { actor_chat_user_id: callerId(req), status: 'revoked', memberships: [] },
            brain,
          );
        } catch (error) {
          const notInBrain = error instanceof BrainProvisioningError && error.status === 404;
          if (!notInBrain) {
            /** Revoke in the Brain first: an account deleted here but still active there
             * could keep TSPI access through another client. */
            throw new TspiUsersError(502, 'brain_unavailable', brainErrorMessage(error));
          }
        }
      }
      await deps.deleteAccount(account.id);
      logger.info(`[tspiUsers] ${callerId(req)} deleted ${account.id} (${account.email ?? ''})`);
      return res.status(200).json({ message: 'User deleted' });
    } catch (error) {
      return sendError(res, error, 'delete');
    }
  }

  return {
    list,
    update,
    activate: setActive(true),
    deactivate: setActive(false),
    remove,
  };
}
