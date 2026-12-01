import { useEffect, useId, useMemo, useState } from 'react';
import { Plus, X } from 'lucide-react';
import {
  Tag,
  Input,
  Label,
  Button,
  Switch,
  Spinner,
  Checkbox,
  Dropdown,
  OGDialog,
  OGDialogTemplate,
  useToastContext,
} from '@librechat/client';
import type {
  TTspiRole,
  TTspiAdminUser,
  TTspiClinicRole,
  TTspiBrainStatus,
  TTspiAdminClinic,
  TTspiAdminVocabulary,
  TTspiAdminMembershipInput,
} from 'librechat-data-provider';
import type { AccessDraft, ChatDraft } from './access';
import {
  buildUpdate,
  draftFromUser,
  isDoctorDraft,
  applyRoleTemplate,
  chatDraftFromUser,
  toggleCapability,
  withMembershipRole,
  roleOrClinicChanged,
} from './access';
import { useUpdateTspiAdminUserMutation } from '~/data-provider';
import { TSPI_ROLE_OPTIONS, vocabLabel } from './labels';
import { NotificationSeverity } from '~/common';
import { apiErrorMessage } from './errors';
import { useLocalize } from '~/hooks';

const OTHER_CLINIC = '__other__';
const STATUSES: TTspiBrainStatus[] = ['active', 'suspended', 'revoked'];

type Props = {
  user: TTspiAdminUser;
  clinics: TTspiAdminClinic[];
  vocabulary: TTspiAdminVocabulary | null;
  brainConnected: boolean;
  isSelf: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
};

const clinicValue = (clinic: TTspiAdminClinic) => clinic.legacyRef ?? clinic.code;

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-3 rounded-lg border border-border-light p-4">
      <h3 className="text-sm font-semibold text-text-primary">{title}</h3>
      {children}
    </section>
  );
}

function MembershipEditor({
  membership,
  clinic,
  vocabulary,
  onChange,
  onRemove,
}: {
  membership: TTspiAdminMembershipInput;
  clinic: TTspiAdminClinic | undefined;
  vocabulary: TTspiAdminVocabulary;
  onChange: (next: TTspiAdminMembershipInput) => void;
  onRemove: () => void;
}) {
  const localize = useLocalize();
  const groupId = useId();
  const clinicLabel = clinic ? `${clinic.name} (${clinic.code})` : membership.clinicCode;
  return (
    <div
      role="group"
      aria-labelledby={`${groupId}-clinic`}
      className="flex flex-col gap-2 rounded-md border border-border-light p-3"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span id={`${groupId}-clinic`} className="min-w-0 flex-1 truncate text-sm font-medium">
          {clinicLabel}
        </span>
        <Dropdown
          value={membership.role}
          ariaLabel={localize('com_tspi_users_membership_role')}
          onChange={(value) =>
            onChange(
              withMembershipRole(
                membership,
                value as TTspiClinicRole,
                vocabulary.defaultCapabilities,
              ),
            )
          }
          options={vocabulary.clinicRoles.map((role) => ({
            value: role,
            label: vocabLabel(localize, role),
          }))}
        />
        <Dropdown
          value={membership.status}
          ariaLabel={localize('com_tspi_users_membership_status')}
          onChange={(value) => onChange({ ...membership, status: value as TTspiBrainStatus })}
          options={STATUSES.map((status) => ({
            value: status,
            label: vocabLabel(localize, status),
          }))}
        />
        <Button
          type="button"
          size="icon"
          variant="ghost"
          aria-label={localize('com_tspi_users_membership_remove', { clinic: clinicLabel })}
          onClick={onRemove}
        >
          <X className="size-4" aria-hidden="true" />
        </Button>
      </div>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {vocabulary.capabilities.map((capability) => {
          const id = `${groupId}-${capability}`;
          const blocked = capability === 'approve_treatment_plans' && membership.role !== 'doctor';
          return (
            <div key={capability} className="flex items-center gap-2">
              <Checkbox
                id={id}
                aria-labelledby={`${id}-label`}
                checked={membership.capabilities.includes(capability)}
                disabled={blocked}
                onCheckedChange={(checked) =>
                  onChange(toggleCapability(membership, capability, checked === true))
                }
              />
              <Label id={`${id}-label`} htmlFor={id} className="text-sm font-normal">
                {vocabLabel(localize, capability)}
              </Label>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export default function UserDialog({
  user,
  clinics,
  vocabulary,
  brainConnected,
  isSelf,
  open,
  onOpenChange,
}: Props) {
  const localize = useLocalize();
  const fieldId = useId();
  const { showToast } = useToastContext();
  const mutation = useUpdateTspiAdminUserMutation();
  /** null while the Brain is unreachable: the dialog then edits chat fields only. */
  const vocab = brainConnected ? vocabulary : null;

  const [chat, setChat] = useState<ChatDraft>(() => chatDraftFromUser(user));
  const [access, setAccess] = useState<AccessDraft>(() => draftFromUser(user));
  const [newClinic, setNewClinic] = useState<string | null>(null);
  const [otherClinic, setOtherClinic] = useState(false);

  useEffect(() => {
    if (!open) {
      return;
    }
    setChat(chatDraftFromUser(user));
    setAccess(draftFromUser(user));
    setNewClinic(null);
    setOtherClinic(
      user.tspiClinicId != null && !clinics.some((c) => clinicValue(c) === user.tspiClinicId),
    );
  }, [open, user, clinics]);

  const roleChanged = roleOrClinicChanged(user, chat);
  const clinicByCode = useMemo(() => new Map(clinics.map((c) => [c.code, c])), [clinics]);
  const addableClinics = clinics.filter(
    (c) => !access.memberships.some((m) => m.clinicCode === c.code),
  );

  /** Option B: a role or clinic change redraws the Brain section from the role's template, so
   * what the dialog shows is what the save leaves behind. */
  const updateChat = (next: ChatDraft) => {
    setChat(next);
    if (!vocab || !roleOrClinicChanged(user, next)) {
      setAccess(draftFromUser(user));
      setNewClinic(null);
      return;
    }
    const preview = applyRoleTemplate(
      draftFromUser(user),
      next.tspiRole,
      next.tspiClinicId,
      clinics,
      vocab.defaultCapabilities,
    );
    setAccess(preview.draft);
    setNewClinic(preview.newClinic);
  };

  const setMembership = (code: string, next: TTspiAdminMembershipInput | null) =>
    setAccess((current) => ({
      ...current,
      memberships: next
        ? current.memberships.map((m) => (m.clinicCode === code ? next : m))
        : current.memberships.filter((m) => m.clinicCode !== code),
    }));

  const save = async () => {
    const update = buildUpdate(user, chat, vocab ? access : null, newClinic);
    if (!update.chat && !update.brain) {
      onOpenChange(false);
      return;
    }
    try {
      const result = await mutation.mutateAsync({ userId: user.id, update });
      if (result.brainError) {
        showToast({
          message: localize('com_tspi_users_saved_brain_failed', { error: result.brainError }),
          severity: NotificationSeverity.WARNING,
        });
      } else {
        showToast({ message: localize('com_tspi_users_saved') });
      }
      onOpenChange(false);
    } catch (error) {
      showToast({
        message: apiErrorMessage(error) ?? localize('com_tspi_users_save_failed'),
        severity: NotificationSeverity.ERROR,
      });
    }
  };

  const clinicOptions = [
    { value: '', label: localize('com_tspi_users_no_clinic') },
    ...clinics.map((c) => ({ value: clinicValue(c), label: `${c.name} (${c.code})` })),
    { value: OTHER_CLINIC, label: localize('com_tspi_users_clinic_other') },
  ];

  const main = (
    <div className="flex max-h-[65vh] flex-col gap-4 overflow-y-auto pr-1">
      <p className="text-sm text-text-secondary">
        {user.email}
        {user.username ? ` · ${user.username}` : ''} · {user.provider}
      </p>

      <Section title={localize('com_tspi_users_section_chat')}>
        <div className="flex flex-col gap-1">
          <Label htmlFor={`${fieldId}-name`}>{localize('com_ui_name')}</Label>
          <Input
            id={`${fieldId}-name`}
            value={chat.name}
            maxLength={200}
            onChange={(e) => setChat({ ...chat, name: e.target.value })}
          />
        </div>
        <div className="flex items-center justify-between gap-3">
          <div className="flex flex-col">
            <Label id={`${fieldId}-admin`}>{localize('com_tspi_users_chat_admin')}</Label>
            <span className="text-xs text-text-secondary">
              {isSelf
                ? localize('com_tspi_users_chat_admin_self')
                : localize('com_tspi_users_chat_admin_hint')}
            </span>
          </div>
          <Switch
            aria-labelledby={`${fieldId}-admin`}
            checked={chat.chatAdmin}
            disabled={isSelf}
            onCheckedChange={(checked) => setChat({ ...chat, chatAdmin: checked })}
          />
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="flex flex-col gap-1">
            <Label id={`${fieldId}-role`}>{localize('com_tspi_users_tspi_role')}</Label>
            <Dropdown
              value={chat.tspiRole ?? ''}
              aria-labelledby={`${fieldId}-role`}
              variant="field"
              onChange={(value) =>
                updateChat({ ...chat, tspiRole: (value || null) as TTspiRole | null })
              }
              options={[
                { value: '', label: localize('com_tspi_users_no_role') },
                ...TSPI_ROLE_OPTIONS.map((role) => ({
                  value: role,
                  label: vocabLabel(localize, role),
                })),
              ]}
            />
          </div>
          <div className="flex flex-col gap-1">
            <Label id={`${fieldId}-clinic`}>{localize('com_tspi_users_clinic')}</Label>
            {vocab && !otherClinic ? (
              <Dropdown
                value={chat.tspiClinicId ?? ''}
                aria-labelledby={`${fieldId}-clinic`}
                variant="field"
                onChange={(value) => {
                  if (value === OTHER_CLINIC) {
                    setOtherClinic(true);
                    return;
                  }
                  updateChat({ ...chat, tspiClinicId: value || null });
                }}
                options={clinicOptions}
              />
            ) : (
              <Input
                aria-labelledby={`${fieldId}-clinic`}
                value={chat.tspiClinicId ?? ''}
                maxLength={200}
                placeholder={localize('com_tspi_users_clinic_placeholder')}
                onChange={(e) => updateChat({ ...chat, tspiClinicId: e.target.value || null })}
              />
            )}
          </div>
        </div>
      </Section>

      {vocab ? (
        <Section title={localize('com_tspi_users_section_brain')}>
          {roleChanged && (
            <p
              role="status"
              className="rounded-md border border-status-info-border bg-status-info-subtle px-3 py-2 text-sm text-text-secondary"
            >
              {localize('com_tspi_users_template_preview')}
            </p>
          )}
          {user.brain == null && !roleChanged && (
            <p className="text-sm text-text-secondary">{localize('com_tspi_users_not_in_brain')}</p>
          )}
          {user.brain && (
            <div className="flex items-center gap-2 text-sm">
              <span className="text-text-secondary">{localize('com_tspi_users_brain_status')}</span>
              <Tag
                label={vocabLabel(localize, user.brain.status)}
                variant={user.brain.status === 'active' ? 'success' : 'warning'}
              />
            </div>
          )}

          <fieldset className="flex flex-col gap-2">
            <legend className="mb-1 text-sm font-medium">
              {localize('com_tspi_users_platform_roles')}
            </legend>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {vocab.platformRoles.map((role) => {
                const id = `${fieldId}-platform-${role}`;
                return (
                  <div key={role} className="flex items-center gap-2">
                    <Checkbox
                      id={id}
                      aria-labelledby={`${id}-label`}
                      checked={access.platformRoles.includes(role)}
                      disabled={isSelf && role === 'platform_admin'}
                      onCheckedChange={(checked) =>
                        setAccess((current) => ({
                          ...current,
                          platformRoles:
                            checked === true
                              ? [...new Set([...current.platformRoles, role])].sort()
                              : current.platformRoles.filter((r) => r !== role),
                        }))
                      }
                    />
                    <Label id={`${id}-label`} htmlFor={id} className="text-sm font-normal">
                      {vocabLabel(localize, role)}
                    </Label>
                  </div>
                );
              })}
            </div>
          </fieldset>

          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-sm font-medium">{localize('com_tspi_users_memberships')}</span>
              {addableClinics.length > 0 && !newClinic && (
                <Dropdown
                  value=""
                  ariaLabel={localize('com_tspi_users_membership_add')}
                  icon={<Plus className="size-4" aria-hidden="true" />}
                  label={localize('com_tspi_users_membership_add')}
                  onChange={(code) => {
                    if (!code) {
                      return;
                    }
                    setAccess((current) => ({
                      ...current,
                      memberships: [
                        ...current.memberships,
                        {
                          clinicCode: code,
                          role: 'clinic_staff',
                          capabilities: [...vocab.defaultCapabilities.clinic_staff].sort(),
                          status: 'active',
                        },
                      ],
                    }));
                  }}
                  options={addableClinics.map((c) => ({
                    value: c.code,
                    label: `${c.name} (${c.code})`,
                  }))}
                />
              )}
            </div>
            {newClinic && (
              <p className="rounded-md border border-status-warning-border bg-status-warning-subtle px-3 py-2 text-sm text-text-secondary">
                {localize('com_tspi_users_new_clinic', { clinic: newClinic })}
              </p>
            )}
            {access.memberships.length === 0 && !newClinic && (
              <p className="text-sm text-text-secondary">
                {localize('com_tspi_users_no_memberships')}
              </p>
            )}
            {access.memberships.map((membership) => (
              <MembershipEditor
                key={membership.clinicCode}
                membership={membership}
                clinic={clinicByCode.get(membership.clinicCode)}
                vocabulary={vocab}
                onChange={(next) => setMembership(membership.clinicCode, next)}
                onRemove={() => setMembership(membership.clinicCode, null)}
              />
            ))}
          </div>

          {(isDoctorDraft(access) || user.brain?.doctor) && (
            <div className="flex items-center justify-between gap-3">
              <div className="flex flex-col">
                <Label id={`${fieldId}-licence`}>
                  {localize('com_tspi_users_licence_verified')}
                </Label>
                <span className="text-xs text-text-secondary">
                  {localize('com_tspi_users_licence_hint')}
                </span>
              </div>
              <Switch
                aria-labelledby={`${fieldId}-licence`}
                checked={access.licenseVerified}
                onCheckedChange={(checked) =>
                  setAccess((current) => ({ ...current, licenseVerified: checked }))
                }
              />
            </div>
          )}
        </Section>
      ) : (
        <p className="rounded-md border border-status-warning-border bg-status-warning-subtle px-3 py-2 text-sm text-text-secondary">
          {localize('com_tspi_users_brain_offline_edit')}
        </p>
      )}
    </div>
  );

  return (
    <OGDialog open={open} onOpenChange={onOpenChange}>
      <OGDialogTemplate
        title={localize('com_tspi_users_edit_title', { name: user.name || user.email })}
        showCloseButton={true}
        className="w-11/12 md:max-w-2xl"
        main={main}
        buttons={
          <Button variant="submit" type="button" disabled={mutation.isLoading} onClick={save}>
            {mutation.isLoading ? <Spinner /> : localize('com_ui_save')}
          </Button>
        }
      />
    </OGDialog>
  );
}
