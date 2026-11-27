import { CyberSourceGateway, GatewayError, cyberSourceRequest, verifyCaptureContext } from './gateway';
import { merchantCustomerReference } from './customer-reference';
import { gatewayEnvironment, gatewayEndpoints, type GatewayEnvironment } from './environment';
import type { BillTo, BrowserDevice, CaptureContextResult, PaymentInput, PaymentResult, VerifiedTransientToken } from './types';

type Json = Record<string, any>;

/** Supplied from the customer's server-side vault row, never from browser metadata. */
export interface SavedCardIdentity {
  gateway_token: string;
  brand: string;
  last4: string;
  exp_month: number;
  exp_year: number;
}

export interface SavedCardSessionInput {
  reference: string;
  amount: string;
  currency: string;
  billTo: BillTo;
  language?: string;
}

function assertSavedCard(method: SavedCardIdentity) {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(method.gateway_token) ||
    !['Visa', 'Mastercard', 'American Express'].includes(method.brand) || !/^\d{4}$/.test(method.last4) ||
    !Number.isInteger(method.exp_month) || method.exp_month < 1 || method.exp_month > 12 ||
    !Number.isInteger(method.exp_year) || method.exp_year < 2000 || method.exp_year > 2099) {
    throw new Error('Invalid saved card metadata');
  }
}

/**
 * Unified Checkout resolves one saved TMS payment instrument to a transient token.
 * It performs no financial orchestration: the browser uses autoProcessing:false,
 * never calls complete(), and the existing server-side 3DS/locks remain in charge.
 *
 * Provider contracts:
 * https://developer.cybersource.com/docs/cybs/en-us/digital-accept-flex/developer/all/rest/digital-accept-flex/uc-intro/uc-pay-methods-intro/uc-pay-methods-pay-tkn.html
 * https://github.com/CyberSource/cybersource-rest-client-node/blob/master/docs/Ucv1sessionsCompleteMandate.md
 */
export class SavedCardGateway {
  constructor(readonly environment: GatewayEnvironment = gatewayEnvironment()) { gatewayEndpoints(environment); }

  async createSession(method: SavedCardIdentity, input: SavedCardSessionInput): Promise<CaptureContextResult> {
    assertSavedCard(method);
    if (input.currency !== 'HNL') throw new Error('Only HNL payments are enabled');
    if (!/^\d{1,10}\.\d{2}$/.test(input.amount) || Number(input.amount) <= 0 || !input.reference) throw new Error('Invalid saved card order');
    const origin = new URL(process.env.PAY_PUBLIC_URL ?? '').origin;
    if (new URL(origin).protocol !== 'https:') throw new Error('Saved card checkout requires HTTPS');
    const token = await cyberSourceRequest<string>(this.environment, 'POST', '/uc/v1/sessions', {
      targetOrigins: [origin], allowedCardNetworks: ['VISA', 'MASTERCARD', 'AMEX'], allowedPaymentTypes: ['TMS_TOKEN'],
      paymentConfigurations: { TMS_TOKEN: { paymentInstruments: [{ id: method.gateway_token }] } },
      country: 'HN', locale: input.language === 'en' ? 'en_US' : 'es_MX', buttonType: 'PAY',
      captureMandate: { billingType: 'NONE', requestEmail: false, requestPhone: false, requestShipping: false,
        requestSaveCredentials: false },
      // Explicit suppression prevents inherited merchant settings enabling browser charges.
      completeMandate: { suppress: true },
      transientTokenResponseOptions: { includeCardPrefix: false },
      data: { clientReferenceInformation: { code: input.reference },
        orderInformation: { amountDetails: { totalAmount: input.amount, currency: input.currency }, billTo: input.billTo } },
    }, true);
    if (typeof token !== 'string') throw new Error('Invalid saved card capture context response');
    return this.readCaptureContext(token);
  }

  async readCaptureContext(token: string): Promise<CaptureContextResult> {
    const origin = new URL(process.env.PAY_PUBLIC_URL ?? '').origin;
    const payload = await verifyCaptureContext(token, this.environment);
    const contexts = payload.ctx as Array<{ data?: Json }> | undefined;
    const data = contexts?.find(item => item.data?.clientLibrary)?.data;
    const clientLibrary = String(data?.clientLibrary ?? '');
    const clientLibraryIntegrity = String(data?.clientLibraryIntegrity ?? '');
    const library = new URL(clientLibrary);
    // UC v1's official CSP specifies the API origin for SDK/frames/connects.
    // https://developer.cybersource.com/docs/cybs/en-us/digital-accept-flex/developer/all/rest/digital-accept-flex/uc-intro/uc-appendix/uc-security-recs.html
    if (library.origin !== gatewayEndpoints(this.environment).api || library.username || library.password ||
      !/^sha(256|384|512)-[A-Za-z0-9+/=]+$/.test(clientLibraryIntegrity) ||
      !Array.isArray(data?.targetOrigins) || data.targetOrigins.length !== 1 || data.targetOrigins[0] !== origin ||
      (data.allowedPaymentTypes !== undefined && (!Array.isArray(data.allowedPaymentTypes) ||
        data.allowedPaymentTypes.length !== 1 || data.allowedPaymentTypes[0] !== 'TMS_TOKEN')) ||
      (data.completeMandate !== undefined && data.completeMandate.suppress !== true)) {
      throw new Error('Invalid saved card capture context configuration');
    }
    return { captureContext: token, clientLibrary, clientLibraryIntegrity, expiresAt: new Date(payload.exp! * 1000).toISOString() };
  }

  async verifyToken(tokenJwt: string, captureContext: string, method: SavedCardIdentity): Promise<VerifiedTransientToken> {
    assertSavedCard(method);
    await this.readCaptureContext(captureContext);
    // Official UC verification uses the public key INSIDE the signed context.
    // This rejects a valid transient token from a different context/customer.
    // https://developer.cybersource.com/docs/cybs/en-us/digital-accept-flex/developer/all/rest/digital-accept-flex/uc-intro/uc-tokens-intro/uc-tokens-verification.html
    const token = await new CyberSourceGateway(this.environment).verifyTransientToken(tokenJwt, captureContext);
    if (token.brand !== method.brand || token.last4 !== method.last4 ||
      Number(token.expirationMonth) !== method.exp_month || Number(token.expirationYear) !== method.exp_year) {
      throw new Error('Saved card token does not match selected method');
    }
    return token;
  }

  /** Separate UC authorization adapter; current Microform payment serialization is untouched. */
  async paySaved(input: PaymentInput & { device: BrowserDevice }): Promise<PaymentResult> {
    if (input.currency !== 'HNL') throw new Error('Only HNL payments are enabled');
    const auth = input.authentication;
    if (auth.status !== 'authenticated' || !auth.commerceIndicator ||
      (input.token.cardType === '002' ? !auth.authentication?.ucafAuthenticationData || !auth.authentication.ucafCollectionIndicator : !auth.authentication?.cavv)) {
      throw new Error('Verified authentication proof required');
    }
    try {
      // Official UC sample: payer-auth uses jti; Payments uses transientTokenJwt.
      // https://github.com/CyberSource/cybersource-unified-checkout-sample-java/blob/main/src/main/java/com/cybersource/example/service/PaymentsService.java
      const data = await cyberSourceRequest<Json>(this.environment, 'POST', '/pts/v2/payments', {
        clientReferenceInformation: { code: input.reference },
        processingInformation: { capture: true, commerceIndicator: auth.commerceIndicator },
        tokenInformation: { transientTokenJwt: input.token.tokenJwt },
        paymentInformation: { card: { type: input.token.cardType } },
        deviceInformation: input.device,
        orderInformation: { amountDetails: { totalAmount: input.amount, currency: input.currency }, billTo: input.billTo },
        buyerInformation: { merchantCustomerId: merchantCustomerReference(input.customerId) },
        consumerAuthenticationInformation: auth.authentication,
      });
      const status = String(data.status ?? 'UNKNOWN');
      const transactionId = typeof data.id === 'string' ? data.id : undefined;
      const amount = data.orderInformation?.amountDetails?.authorizedAmount;
      const currency = data.orderInformation?.amountDetails?.currency;
      const matches = (amount === undefined || Number(amount).toFixed(2) === input.amount) &&
        (currency === undefined || currency === input.currency);
      const success = matches && Boolean(transactionId) && status === 'AUTHORIZED';
      const declined = !transactionId && ['DECLINED', 'INVALID_REQUEST', 'FAILED'].includes(status);
      return { transactionId, status: success ? 'succeeded' : declined ? 'declined' : transactionId ? 'pending' : 'unknown',
        gatewayStatus: matches ? status : 'AMOUNT_MISMATCH', amount, currency, reference: input.reference,
        authorizationCode: data.processorInformation?.approvalCode, reason: data.errorInformation?.reason, submittedAt: data.submitTimeUtc };
    } catch (error) {
      if (error instanceof GatewayError && !error.transactionId && [400, 401, 403, 404, 422].includes(error.status)) {
        return { status: 'declined', gatewayStatus: `HTTP_${error.status}`, reason: error.reason };
      }
      return { status: 'unknown', gatewayStatus: error instanceof GatewayError ? `HTTP_${error.status}` : 'NETWORK_UNCERTAIN',
        transactionId: error instanceof GatewayError ? error.transactionId : undefined,
        reason: error instanceof GatewayError ? error.reason : 'Verification required before any retry' };
    }
  }
}
