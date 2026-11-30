const finalStates = new Set(['active', 'invoice_paid', 'sandbox_only']);
const pendingStates = new Set(['pending', 'sending', 'retry', 'awaiting_reservation', 'awaiting_move_in']);
const transientErrors = new Set([
  'STOREGANISE_RESERVATION_PENDING', 'STOREGANISE_INVOICE_PREPARING',
  'STOREGANISE_WRITE_UNCONFIRMED', 'STOREGANISE_STEP_WRITE_UNCONFIRMED',
  'STOREGANISE_BALANCE_NOT_SETTLED', 'STOREGANISE_SYNC_UNAVAILABLE',
  'STOREGANISE_NETWORK_ERROR', 'STOREGANISE_REQUEST_FAILED_429',
]);

export function isFinalStoreganiseState(status: string | null | undefined): boolean {
  return finalStates.has(status ?? '');
}

/** Recovery can read back an ambiguous operation, but the existing worker must
 * still refuse to replay an unconfirmed financial write. */
export function isTransientStoreganiseError(code: string | null | undefined): boolean {
  return transientErrors.has(code ?? '') || /^STOREGANISE_REQUEST_FAILED_5\d\d$/.test(code ?? '') ||
    /^STOREGANISE_INVALID_RESPONSE(?:_\d{3})?$/.test(code ?? '');
}

export function canRecoverStoreganiseDelivery(
  status: string | null | undefined, code?: string | null,
): boolean {
  if (isFinalStoreganiseState(status)) return false;
  return pendingStates.has(status ?? '') || (status === 'review' && isTransientStoreganiseError(code));
}
