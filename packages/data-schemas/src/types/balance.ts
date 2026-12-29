import type { BalanceRefillMode, RefillIntervalUnit } from 'librechat-data-provider';
import type { Document, Types } from 'mongoose';
import type { TransactionData } from './transaction';

/** Whole credits held against a balance while the request that reserved them is in flight */
export interface IBalanceReservation {
  id: string;
  amount: number;
  expiresAt: Date;
}

/** An applied auto-refill whose ledger transaction has not been confirmed as recorded */
export interface IBalancePendingRefill {
  transactionId: Types.ObjectId;
  rawAmount: number;
  context?: 'autoRefill' | 'balanceReset';
}

/** A debit that its sender may repeat until `until`. */
export interface IBalanceDebit {
  id: string;
  until: Date;
}

export interface IBalance extends Document {
  user: Types.ObjectId;
  tokenCredits: number;
  // Automatic refill settings
  autoRefillEnabled: boolean;
  refillIntervalValue: number;
  refillIntervalUnit: RefillIntervalUnit;
  lastRefill: Date;
  refillAmount: number;
  refillMode?: BalanceRefillMode;
  refillAnchor?: string | null;
  /** Credits granted at the start of the current period, kept when the configured amount changes */
  allotment?: number;
  /** When `allotment` was granted; stale once `lastRefill` is later */
  allottedAt?: Date;
  tenantId?: string;
  /** Reservation state is excluded from reads unless explicitly selected */
  reservations?: IBalanceReservation[];
  /** Sum of `reservations` amounts, maintained by the same writes */
  reservedCredits?: number;
  pendingRefill?: IBalancePendingRefill;
  /** Debits that came with an id and may still be sent again, so that none is applied twice */
  appliedDebits?: IBalanceDebit[];
}

/** Plain data fields for creating or updating a balance record (no Mongoose Document methods) */
export interface IBalanceUpdate {
  user?: string;
  tokenCredits?: number;
  autoRefillEnabled?: boolean;
  refillIntervalValue?: number;
  refillIntervalUnit?: RefillIntervalUnit;
  refillAmount?: number;
  refillMode?: BalanceRefillMode;
  refillAnchor?: string | null;
  lastRefill?: Date;
  allotment?: number;
  allottedAt?: Date;
}

/** Holds credits against a user's balance for the lifetime of one in-flight request */
export interface BalanceReservationRequest {
  user: string;
  /** Unique per request; the release addresses the reservation by this id */
  reservationId: string;
  /** Credits the request is admitted against */
  amount: number;
  /** An unreleased reservation stops counting against the balance at this instant */
  expiresAt: Date;
  /** Creates the balance record with these fields when the user has none */
  initialBalance?: IBalanceUpdate;
  /** Current request policy; synchronized before existing-record admission without changing credits. */
  refillPolicy?: Pick<
    IBalanceUpdate,
    'refillAmount' | 'refillIntervalValue' | 'refillIntervalUnit' | 'refillAnchor'
  > & {
    autoRefillEnabled: boolean;
    refillMode: BalanceRefillMode;
  };
}

export interface BalanceReservationRenewal {
  user: string;
  reservationId: string;
  expiresAt: Date;
}

export interface BalanceReservationTransfer extends BalanceReservationRenewal {
  /** The id the reservation goes by from now on, so that only one holder can take it over */
  nextId: string;
}

export interface BalanceReservationRelease {
  user: string;
  reservationId: string;
  /** The amount that was reserved. Charges of the run may have lowered it since. */
  amount: number;
}

/** What a run that executes in another process asks for, without the terms of the balance. */
export type RemoteBalanceReservation = Pick<
  BalanceReservationRequest,
  'user' | 'reservationId' | 'amount' | 'expiresAt'
>;

/** A computed transaction, its user named beside it. */
export type RemoteTransaction = Pick<TransactionData, 'tokenType'> &
  Partial<Omit<TransactionData, 'user' | 'tokenType'>>;

/**
 * Charges for a process that may only read balances. The one that answers applies its own
 * settings: start balance and refills are never taken from whoever asks.
 */
export interface BalanceDebitResult {
  tokenCredits: number;
  /** What the named reservation holds afterwards. Absent where nobody asked or none was told. */
  held?: number;
}

export interface RemoteCharges {
  /** Records what was spent. */
  record: (user: string, docs: RemoteTransaction[]) => Promise<void>;
  /**
   * Takes credits off the balance. They come out of what `holdId`
   * holds for the run first, as in `updateBalance`.
   */
  debit: (user: string, credits: number, holdId?: string) => Promise<BalanceDebitResult>;
  reserve: (request: RemoteBalanceReservation) => Promise<BalanceReservationResult | null>;
  renew: (renewal: BalanceReservationRenewal) => Promise<void>;
  take: (transfer: BalanceReservationTransfer) => Promise<boolean>;
  release: (release: BalanceReservationRelease) => Promise<void>;
}

export interface BalanceReservationResult {
  reserved: boolean;
  /** Credits not held by other in-flight requests, after any auto-refill */
  balance: number;
}
