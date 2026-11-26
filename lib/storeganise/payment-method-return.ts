import { storeganiseBookingReturn } from './browser-entry';
import { StoreganiseIntegrationError } from './config';

/** Billing's native _n flag requests a fresh payment-method list on return.
 * It is a UI hint, never evidence that a bank registration succeeded. */
export function validateMethodReturn(value: unknown, expectedOrigin?: string): URL | undefined {
  const target = storeganiseBookingReturn(value);
  if (target && (target.pathname !== '/account/billing' || target.hash ||
      (expectedOrigin !== undefined && target.origin !== expectedOrigin) ||
      Array.from(target.searchParams.keys()).some(key => key !== '_n') ||
      target.searchParams.getAll('_n').length > 1 ||
      (target.searchParams.has('_n') && !/^[01]$/.test(target.searchParams.get('_n') ?? '')))) {
    throw new StoreganiseIntegrationError('INVALID_STOREGANISE_RETURN_URL', 403);
  }
  return target;
}

/** Only a persisted, verified card may trigger the native successful-return hint. */
export function methodReturnUrl(value: string, verifiedSaved = false): string {
  const target = validateMethodReturn(value);
  if (!target) throw new StoreganiseIntegrationError('INVALID_STOREGANISE_RETURN_URL', 403);
  const nativeFlag = target.searchParams.get('_n') ?? '0';
  target.searchParams.delete('_n');
  if (verifiedSaved) target.searchParams.set('_n', nativeFlag);
  return target.href;
}
