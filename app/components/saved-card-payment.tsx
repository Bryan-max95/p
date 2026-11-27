'use client';

import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { paymentRequest, type PaymentSession } from '@/hooks/use-payment-session';
import type { BillTo } from '@/lib/cybersource/types';
import { BillingDetailsFields, readBillingDetails } from './billing-details-fields';

export interface SavedCardSummary { id: string; brand: string; last4: string; expMonth: number; expYear: number }
export interface SavedCardStartBody { methodId: string; billingDetails?: BillTo }
export interface SavedCheckoutContext { contextId: string; captureContext: string; clientLibrary: string; clientLibraryIntegrity: string }
export interface SavedCardPaymentBody extends SavedCardStartBody {
  contextId: string; transientToken: string;
  browser: { language: string; colorDepth: number; height: number; width: number; timezoneOffset: number };
}
interface Props {
  session: PaymentSession; language: 'es' | 'en'; disabled: boolean; active: boolean;
  onActiveChange(active: boolean): void;
  onStart(body: SavedCardStartBody): Promise<SavedCheckoutContext | undefined>;
  onPay(body: SavedCardPaymentBody): Promise<unknown>;
  onBusyChange?(busy: boolean): void;
  error?: string;
}
interface TokenizationCheckout {
  mount(containers: { paymentSelection: string; paymentScreen: string }): Promise<string>;
  destroy(): void;
}
interface UnifiedClient {
  createCheckout(options: { autoProcessing: false }): Promise<TokenizationCheckout>;
  destroy(): void;
}
declare global {
  interface Window { VAS?: { UnifiedCheckout(context: string): Promise<UnifiedClient> } }
}

const expired = (method: SavedCardSummary) => new Date(method.expYear, method.expMonth, 1).getTime() <= Date.now();
const libraryLoads = new Map<string, Promise<void>>();
async function loadLibrary(url: string, integrity: string) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port || parsed.hash ||
      !/(^|\.)cybersource\.com$/.test(parsed.hostname) || !/^sha(256|384|512)-[A-Za-z0-9+/=]+$/.test(integrity)) {
    throw new Error('INVALID_CAPTURE_CONTEXT');
  }
  const key = `${url}|${integrity}`;
  if (!libraryLoads.has(key)) {
    libraryLoads.set(key, new Promise<void>((resolve, reject) => {
      const script = document.createElement('script');
      script.src = url; script.integrity = integrity; script.crossOrigin = 'anonymous'; script.async = true;
      script.onload = () => resolve();
      script.onerror = () => { libraryLoads.delete(key); script.remove(); reject(new Error('SECURE_FIELDS_UNAVAILABLE')); };
      document.head.appendChild(script);
    }));
  }
  await libraryLoads.get(key)!;
}

/** UC collects credentials for the saved token only. All financial processing stays server-side. */
export function SavedCardPayment({ session, language, disabled, active, onActiveChange, onStart, onPay, onBusyChange, error }: Props) {
  const [methods, setMethods] = useState<SavedCardSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadedSessionId, setLoadedSessionId] = useState('');
  const [unavailable, setUnavailable] = useState(false);
  const [selectedId, setSelectedId] = useState('');
  const [capturing, setCapturing] = useState(false);
  const [processing, setProcessing] = useState(false);
  const [sending, setSending] = useState(false);
  const [localError, setLocalError] = useState('');
  const inFlight = useRef(false);
  const run = useRef(0);
  const busyCallback = useRef(onBusyChange);
  const sdk = useRef<{ client?: UnifiedClient; checkout?: TokenizationCheckout }>({});
  const selected = methods.find(method => method.id === selectedId);
  const eligible = Boolean(session.storeganise && session.source !== 'manual' && !session.isDemo);
  const blocked = disabled || processing;

  useEffect(() => { busyCallback.current = onBusyChange; }, [onBusyChange]);

  useEffect(() => {
    if (!eligible) return;
    let current = true;
    paymentRequest<{ methods: SavedCardSummary[] }>('/api/pay/saved-cards').then(result => {
      if (!current) return;
      if (!Array.isArray(result.methods)) throw new Error('INVALID_METHOD_LIST');
      const valid = result.methods.filter(method => typeof method.id === 'string' && typeof method.brand === 'string' &&
        /^\d{4}$/.test(method.last4) && Number.isInteger(method.expMonth) && method.expMonth >= 1 && method.expMonth <= 12 &&
        Number.isInteger(method.expYear) && method.expYear >= 2000 && method.expYear <= 2099);
      setMethods(valid); setSelectedId(valid.find(method => !expired(method))?.id ?? '');
    }).catch(() => { if (current) setUnavailable(true); }).finally(() => {
      if (current) { setLoadedSessionId(session.id); setLoading(false); }
    });
    return () => { current = false; };
  }, [eligible, session.id]);

  useEffect(() => () => {
    run.current++;
    sdk.current.checkout?.destroy(); sdk.current.client?.destroy(); sdk.current = {};
    busyCallback.current?.(false);
  }, []);

  if (!eligible) return null;
  if (loading || loadedSessionId !== session.id) return <p role="status" className="text-xs text-slate-500">{language === 'es' ? 'Consultando tus tarjetas guardadas…' : 'Checking your saved cards…'}</p>;
  if (unavailable) return <p className="text-xs text-slate-500">{language === 'es'
    ? 'No pudimos consultar tus tarjetas guardadas. Puedes continuar con los datos de tu tarjeta.'
    : 'Your saved cards could not be loaded. You can continue by entering your card details.'}</p>;
  if (!methods.length) return null;

  const submit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (blocked || inFlight.current || !selected || expired(selected)) return;
    const details: SavedCardStartBody = { methodId: selected.id,
      ...(session.billingRequired ? { billingDetails: readBillingDetails(event.currentTarget) } : {}) };
    const currentRun = ++run.current;
    inFlight.current = true; setProcessing(true); setLocalError(''); onBusyChange?.(true);
    let client: UnifiedClient | undefined, checkout: TokenizationCheckout | undefined;
    try {
      const context = await onStart(details);
      if (currentRun !== run.current) return;
      if (!context) throw new Error('SAVED_CHECKOUT_UNAVAILABLE');
      await loadLibrary(context.clientLibrary, context.clientLibraryIntegrity);
      if (currentRun !== run.current) return;
      if (!window.VAS?.UnifiedCheckout) throw new Error('SECURE_FIELDS_UNAVAILABLE');
      client = await window.VAS.UnifiedCheckout(context.captureContext);
      if (currentRun !== run.current) return;
      checkout = await client.createCheckout({ autoProcessing: false });
      if (currentRun !== run.current) return;
      sdk.current = { client, checkout };
      // The SDK requires its containers to exist before mounting the hosted UI.
      flushSync(() => setCapturing(true));
      const transientToken = await checkout.mount({ paymentSelection: '#saved-payment-selection', paymentScreen: '#saved-payment-screen' });
      if (currentRun !== run.current) return;
      if (typeof transientToken !== 'string' || transientToken.length < 100 || transientToken.length > 30000) throw new Error('INVALID_TOKEN');
      setCapturing(false); setSending(true);
      // Tokenization-only: do not call checkout.complete(). The existing server
      // claims the attempt, verifies 3DS and submits the authorization/capture.
      await onPay({ ...details, contextId: context.contextId, transientToken, browser: { language: navigator.language,
        colorDepth: screen.colorDepth, height: screen.height, width: screen.width, timezoneOffset: new Date().getTimezoneOffset() } });
    } catch {
      if (currentRun === run.current) setLocalError(language === 'es'
        ? 'No se pudo completar este paso. Consulta el estado del pago antes de intentarlo nuevamente.'
        : 'This step could not be completed. Check the payment status before trying again.');
    } finally {
      checkout?.destroy(); client?.destroy();
      if (currentRun === run.current) {
        sdk.current = {}; inFlight.current = false; setProcessing(false); setCapturing(false); setSending(false); onBusyChange?.(false);
      }
    }
  };

  const useAnother = () => {
    if (sending || (disabled && !capturing)) return;
    run.current++; sdk.current.checkout?.destroy(); sdk.current.client?.destroy(); sdk.current = {};
    inFlight.current = false; setProcessing(false); setCapturing(false); onBusyChange?.(false); onActiveChange(false);
  };

  return <section aria-label={language === 'es' ? 'Tarjetas guardadas' : 'Saved cards'} className="rounded-xl border border-[#1F5C4F]/20 bg-[#f4f8f6] p-4 space-y-4">
    {!active ? <button type="button" disabled={blocked} onClick={() => { setLocalError(''); onActiveChange(true); }}
      className="w-full rounded-lg border border-[#1F5C4F] bg-white px-4 py-3 text-sm font-bold text-[#1F5C4F] disabled:opacity-50">
      {language === 'es' ? 'Usar tarjeta guardada' : 'Use a saved card'}
    </button> : <>
      <form onSubmit={submit} className="space-y-4">
        <fieldset disabled={blocked || capturing} className="space-y-2">
          <legend className="mb-2 text-sm font-bold text-slate-800">{language === 'es' ? 'Selecciona tu tarjeta' : 'Choose your card'}</legend>
          {methods.map(method => <label key={method.id} className="flex cursor-pointer items-center gap-3 rounded-lg border border-slate-200 bg-white p-3 text-sm">
            <input type="radio" name="saved-card" value={method.id} checked={selectedId === method.id} disabled={expired(method)}
              onChange={() => { setSelectedId(method.id); setLocalError(''); }} />
            <span><span className="block font-bold">{method.brand} ···· {method.last4}</span>
              <span className="text-xs text-slate-500">{language === 'es' ? 'Vence' : 'Expires'} {String(method.expMonth).padStart(2, '0')}/{method.expYear}
                {expired(method) ? (language === 'es' ? ' · Vencida' : ' · Expired') : ''}</span></span>
          </label>)}
          {session.billingRequired && <BillingDetailsFields value={session.billingDetails} language={language} />}
        </fieldset>
        <p className="text-xs text-slate-600">{language === 'es'
          ? 'Tu tarjeta se verificará en el formulario seguro del banco, sin volver a introducir su número. Al pagar autorizas el total mostrado.'
          : 'Your card will be verified in the bank’s secure form without entering its number again. By paying you authorize the displayed total.'}</p>
        {!capturing && <button type="submit" disabled={blocked || !selected || expired(selected)}
          className="w-full rounded-lg bg-[#1F5C4F] px-4 py-3 font-bold text-white disabled:opacity-50">
          {blocked ? (language === 'es' ? 'Procesando…' : 'Processing…') : `${language === 'es' ? 'Continuar con tarjeta guardada' : 'Continue with saved card'} · ${session.amount} ${session.currency}`}
        </button>}
      </form>
      {capturing && <div className="space-y-3 rounded-lg bg-white p-3">
        <div id="saved-payment-selection" />
        <div id="saved-payment-screen" />
      </div>}
      {(localError || error) && <p role="alert" className="rounded-lg bg-red-50 p-3 text-xs text-red-700">{localError || error}</p>}
      <button type="button" disabled={sending || (disabled && !capturing)} onClick={useAnother}
        className="w-full text-sm font-bold text-[#1F5C4F] underline disabled:opacity-50">
        {language === 'es' ? 'Usar otra tarjeta' : 'Use another card'}
      </button>
    </>}
  </section>;
}
