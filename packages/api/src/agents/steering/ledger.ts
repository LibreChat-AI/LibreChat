type Limits = { initialMicrousd: number; runMicrousd: number };

function isSpend(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function isBound(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

/** Owner-local, single execution. Reservations are worst-case spend, never refunded. */
export function createSteerSpendLedger({ initialMicrousd, runMicrousd }: Limits): {
  reserveInitial: (bound: number) => boolean;
  confirmInitial: () => void;
  canReserveContinuation: (bound: number, approved: number) => boolean;
  reserveContinuation: (bound: number, approved: number) => boolean;
} {
  if (!isSpend(initialMicrousd) || !isSpend(runMicrousd) || initialMicrousd > runMicrousd) {
    throw new RangeError('SPEND_LIMIT');
  }
  let state: 'fresh' | 'reserved' | 'confirmed' | 'closed' = 'fresh';
  let reserved = 0;
  const canReserveContinuation = (bound: number, approved: number): boolean =>
    state === 'confirmed' &&
    isBound(bound) &&
    isSpend(approved) &&
    bound <= approved &&
    approved <= runMicrousd - reserved;
  return {
    reserveInitial(bound) {
      if (state !== 'fresh' || !isBound(bound) || bound > initialMicrousd) return false;
      reserved = bound;
      state = 'reserved';
      return true;
    },
    confirmInitial() {
      if (state === 'reserved') state = 'confirmed';
    },
    canReserveContinuation,
    reserveContinuation(bound, approved) {
      if (!canReserveContinuation(bound, approved)) return false;
      reserved += approved;
      state = 'closed';
      return true;
    },
  };
}
