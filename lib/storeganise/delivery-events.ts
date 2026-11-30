import { getAccountInvoice } from './invoice-checkout';
import { getRental } from './records';
import { StoreganiseIntegrationError } from './config';

export interface StoreganiseWakeIds {
  invoiceId?: string;
  jobId?: string;
  unitId?: string;
  unitRentalId?: string;
}

/** A newly paid reservation may not have invoice_id yet. Resolve the exact
 * invoice's move-in job through Storeganise, rather than guessing by customer. */
export async function resolveStoreganiseWakeIds(event: string, input: StoreganiseWakeIds) {
  const ids = { ...input };
  if (event === 'invoice.deleted' || (!event.startsWith('invoice.') && event !== 'unitRental.invoice.created')) return ids;
  let invoice;
  if (ids.invoiceId) {
    invoice = await getAccountInvoice(ids.invoiceId);
    if (!invoice.unitRentalId) return ids; // Service invoices have no rental.
    if (ids.unitRentalId && ids.unitRentalId !== invoice.unitRentalId) {
      throw new StoreganiseIntegrationError('STOREGANISE_IDENTITY_MISMATCH', 403);
    }
    ids.unitRentalId = invoice.unitRentalId;
  }
  if (ids.unitRentalId) {
    const rental = await getRental(ids.unitRentalId);
    if (invoice && (rental.ownerId !== invoice.owner.id || rental.siteId !== invoice.siteId)) {
      throw new StoreganiseIntegrationError('STOREGANISE_IDENTITY_MISMATCH', 403);
    }
    if (ids.jobId && rental.moveInJobId && ids.jobId !== rental.moveInJobId) {
      throw new StoreganiseIntegrationError('STOREGANISE_IDENTITY_MISMATCH', 403);
    }
    ids.jobId ??= rental.moveInJobId;
    ids.unitId ??= rental.unitId;
  }
  return ids;
}
