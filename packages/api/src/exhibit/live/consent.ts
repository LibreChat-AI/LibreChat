import { createHash } from 'crypto';
import type { TLiveCall, TLiveQuestion } from 'librechat-data-provider';
import type { LiveServer } from './servers';
import type { ToolKind } from './rules';
import { canonicalJson } from '~/agents/turnContext/canonical';

const digest = (value: unknown): string =>
  createHash('sha256').update(canonicalJson(value)).digest('base64url');

/** A call as the version declares it. */
export const digestCall = ({ server, tool, arguments: fixed, params }: TLiveCall): string =>
  digest({ server, tool, fixed, params });

/**
 * What a person answers as a whole: all calls of a page, and who publishes it, because whoever does
 * decides what the page sends. Names of calls are left out, as they change nothing.
 */
export const digestPage = (publisher: string, calls: Iterable<TLiveCall>): string =>
  digest({ publisher, calls: [...new Set([...calls].map(digestCall))].sort() });

/**
 * What a person agrees to when they allow a call: everything that they were shown about it, and
 * which server it was. If any of it changes, it is another call, and they are asked again. The first
 * of these is stored; a stored one may be any of them, as the server's identity may.
 */
export const digestSeen = (
  publisher: string,
  call: TLiveCall,
  { owner, identities }: Pick<LiveServer, 'owner' | 'identities'>,
  kind: ToolKind,
): string[] =>
  identities.map((identity) =>
    digest({ publisher, call: digestCall(call), owner, identity, kind }),
  );

/**
 * Stands for a question as a whole, so that an answer cannot be about anything else, nor take the
 * place of a consent that the person did not have in front of them.
 */
export const stampOf = (
  version: number,
  question: Pick<TLiveQuestion, 'user' | 'maker' | 'publisher' | 'missing'>,
  offers: readonly { name: string; seen: string }[],
  revision: string | null,
): string =>
  digest({
    version,
    revision,
    user: question.user,
    maker: question.maker.id,
    publisher: question.publisher.id,
    missing: question.missing,
    offers: offers.map(({ name, seen }) => [name, seen]),
  });
