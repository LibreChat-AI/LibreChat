import { createHash } from 'crypto';
import type { TLiveCall, TLiveOffer, TLiveQuestion } from 'librechat-data-provider';
import type { ArtifactConsent } from '@librechat/data-schemas';
import type { LiveServer } from './servers';
import type { ToolKind } from './rules';
import { canonicalJson } from '~/agents/turnContext/canonical';

const digest = (value: unknown): string =>
  createHash('sha256').update(canonicalJson(value)).digest('base64url');

/**
 * What a person agrees to when they allow a call: everything that they were shown about it, and
 * which server it was. If any of it changes, it is another call, and they are asked again.
 */
export const digestCall = (
  { server, tool, arguments: fixed, params }: TLiveCall,
  { owner, identity }: Pick<LiveServer, 'owner' | 'identity'>,
  kind: ToolKind,
): string => digest({ server, tool, fixed, params, owner, identity, kind });

/** Stands for a question as a whole, so that an answer cannot be about anything else. */
export const stampOf = (
  version: number,
  question: Pick<TLiveQuestion, 'maker' | 'publisher' | 'missing'>,
  offers: readonly { offer: TLiveOffer; digest: string }[],
): string =>
  digest({
    version,
    maker: question.maker.id,
    publisher: question.publisher.id,
    missing: question.missing,
    offers: offers.map(({ offer: { name }, digest: call }) => [name, call]),
  });

/** Whoever publishes a version decides what its page sends, so they have to be known as well. */
export const trusts = (
  consent: ArtifactConsent | null,
  publisher: string,
): consent is ArtifactConsent => consent !== null && consent.publishers.includes(publisher);
