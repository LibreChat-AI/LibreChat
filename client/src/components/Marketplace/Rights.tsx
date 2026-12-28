import { useCallback, useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  QueryKeys,
  Permissions,
  isListingKind,
  LISTING_KINDS,
  LISTING_KIND_PERMISSION,
} from 'librechat-data-provider';
import type { ListingKind, TListingRequirement } from 'librechat-data-provider';
import { useAuthContext, useLocalize } from '~/hooks';
import { useGetRole } from '~/data-provider';
import { KINDS } from './meta';

/**
 * Whether the role may create each kind, which installing or updating one needs, as the server
 * checks it. True until the role is known, so the server decides then. A right can change while the
 * app is open, so the role is read again with a listing and on return to its tab; `readAt` says when.
 */
export function useMayCreate() {
  const { user, roles, isAuthenticated } = useAuthContext();
  const queryClient = useQueryClient();
  const name = user?.role ?? '';
  const { dataUpdatedAt: readAt } = useGetRole(name, {
    enabled: isAuthenticated && name !== '',
    refetchOnMount: 'always',
    refetchOnWindowFocus: 'always',
  });
  const role = roles?.[name];
  const may = useCallback(
    (kind: ListingKind) => {
      if (role == null) {
        return true;
      }
      const granted = role.permissions?.[LISTING_KIND_PERMISSION[kind]];
      return granted?.[Permissions.USE] === true && granted[Permissions.CREATE] === true;
    },
    [role],
  );
  /* The install status says what the server allowed when it was read: a changed right reads it again. */
  const granted = role == null ? undefined : LISTING_KINDS.filter(may).join();
  const seen = useRef(granted);
  useEffect(() => {
    if (granted === undefined) {
      return;
    }
    if (seen.current !== undefined && seen.current !== granted) {
      void queryClient.invalidateQueries([QueryKeys.listingInstall]);
    }
    seen.current = granted;
  }, [granted, queryClient]);
  return { may, readAt };
}

/** The kinds the role may not create, among the listing's own and those still to be installed. */
export function lacking(
  may: (kind: ListingKind) => boolean,
  kind: ListingKind,
  requirements: TListingRequirement[] = [],
): ListingKind[] {
  const unmet = requirements.flatMap((item) =>
    item.state !== 'installed' && item.forbidden !== false && isListingKind(item.kind)
      ? [item.kind]
      : [],
  );
  return [...new Set([kind, ...unmet])].filter((item) => !may(item));
}

/** Why the action is off, in the words and style the app puts beside a disabled action. */
export default function Denied({ kinds }: { kinds: ListingKind[] }) {
  const localize = useLocalize();
  if (kinds.length === 0) {
    return null;
  }
  return (
    <div className="flex flex-col gap-1">
      {kinds.map((kind) => (
        <p key={kind} role="note" className="text-text-secondary text-sm">
          {localize(KINDS[kind].denied)}
        </p>
      ))}
    </div>
  );
}
