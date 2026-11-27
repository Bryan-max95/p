/** Additive PostgreSQL schema, shared by the application and the setup command. */
export const schema = `
CREATE TABLE IF NOT EXISTS pay_sessions (
  id uuid PRIMARY KEY, event_id text UNIQUE NOT NULL, launch_hash text UNIQUE NOT NULL,
  access_hash text UNIQUE, customer_id text NOT NULL, order_id text, invoice_id text,
  unit_id text NOT NULL, client_name text NOT NULL, unit_name text NOT NULL, concept text NOT NULL,
  currency varchar(3) NOT NULL, amount numeric(14,2) NOT NULL CHECK (amount > 0), bill_to jsonb NOT NULL,
  environment text NOT NULL CHECK (environment IN ('sandbox','production')), return_url text,
  status text NOT NULL DEFAULT 'open', portal_status text NOT NULL DEFAULT 'pending',
  gateway_transaction_id text, authorization_code text, card_brand text, card_last4 text,
  gateway_status text, failure_reason text, consumed_at timestamptz,
  expires_at timestamptz NOT NULL, paid_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(), is_demo boolean NOT NULL DEFAULT false,
  capture_context text
);
ALTER TABLE pay_sessions ADD COLUMN IF NOT EXISTS is_demo boolean NOT NULL DEFAULT false;
ALTER TABLE pay_sessions ADD COLUMN IF NOT EXISTS capture_context text;
ALTER TABLE pay_sessions ADD COLUMN IF NOT EXISTS reference_usd_amount numeric(14,2);
ALTER TABLE pay_sessions ADD COLUMN IF NOT EXISTS usd_hnl_rate numeric(14,6);
ALTER TABLE pay_sessions ADD COLUMN IF NOT EXISTS fx_source text;
ALTER TABLE pay_sessions ADD COLUMN IF NOT EXISTS fx_indicator_id integer;
ALTER TABLE pay_sessions ADD COLUMN IF NOT EXISTS fx_rate_date text;
ALTER TABLE pay_sessions ADD COLUMN IF NOT EXISTS fx_fetched_at timestamptz;
ALTER TABLE pay_sessions ADD COLUMN IF NOT EXISTS checkout_source text NOT NULL DEFAULT 'storeganise' CHECK (checkout_source IN ('manual','storeganise'));
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='pay_sessions'::regclass
    AND conname='pay_sessions_environment_check' AND pg_get_constraintdef(oid) NOT LIKE '%production%') THEN
    ALTER TABLE pay_sessions DROP CONSTRAINT pay_sessions_environment_check;
    ALTER TABLE pay_sessions ADD CONSTRAINT pay_sessions_environment_check CHECK (environment IN ('sandbox','production'));
  END IF;
END $$;
CREATE TABLE IF NOT EXISTS pay_exchange_rates (
  source text PRIMARY KEY, rate jsonb NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS pay_invoice_once ON pay_sessions (environment, invoice_id) WHERE invoice_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS pay_attempts (
  id uuid PRIMARY KEY, session_id uuid NOT NULL REFERENCES pay_sessions(id), attempt_no int NOT NULL,
  status text NOT NULL, reference text UNIQUE NOT NULL, token_jti text,
  gateway_transaction_id text, gateway_status text, response jsonb, callback_nonce_hash text,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(session_id, attempt_no)
);
CREATE UNIQUE INDEX IF NOT EXISTS pay_token_once ON pay_attempts (token_jti) WHERE token_jti IS NOT NULL;
ALTER TABLE pay_attempts ADD COLUMN IF NOT EXISTS payment_mode text NOT NULL DEFAULT 'payment';
ALTER TABLE pay_attempts ADD COLUMN IF NOT EXISTS last_reconciled_at timestamptz;
CREATE UNIQUE INDEX IF NOT EXISTS pay_transaction_once ON pay_attempts (gateway_transaction_id) WHERE gateway_transaction_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS portal_deliveries (
  id uuid PRIMARY KEY, session_id uuid NOT NULL REFERENCES pay_sessions(id), attempt_count int NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'pending', next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error text, delivered_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(session_id)
);
CREATE TABLE IF NOT EXISTS pay_gateway_credentials (
  provider text NOT NULL, environment text NOT NULL CHECK(environment = 'sandbox'),
  encrypted_payload text NOT NULL, iv text NOT NULL, auth_tag text NOT NULL,
  key_version int NOT NULL DEFAULT 1, updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(provider, environment)
);
CREATE TABLE IF NOT EXISTS pay_audit_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_type text NOT NULL, subject_id text, details jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS pay_pending_attempts ON pay_attempts(status, updated_at);
CREATE INDEX IF NOT EXISTS pay_due_deliveries ON portal_deliveries(status, next_attempt_at);
ALTER TABLE pay_sessions ADD COLUMN IF NOT EXISTS storeganise_context jsonb;
ALTER TABLE pay_sessions ADD COLUMN IF NOT EXISTS storeganise_status text NOT NULL DEFAULT 'disabled';
ALTER TABLE pay_sessions ADD COLUMN IF NOT EXISTS storeganise_payment_id text;
ALTER TABLE pay_sessions ADD COLUMN IF NOT EXISTS storeganise_error text;
ALTER TABLE pay_sessions ADD COLUMN IF NOT EXISTS storeganise_submit_started boolean NOT NULL DEFAULT false;
CREATE TABLE IF NOT EXISTS storeganise_deliveries (
  session_id uuid PRIMARY KEY REFERENCES pay_sessions(id),
  transaction_id text UNIQUE NOT NULL, status text NOT NULL DEFAULT 'pending',
  attempt_count integer NOT NULL DEFAULT 0, payment_write_started boolean NOT NULL DEFAULT false,
  lease_token uuid, lease_until timestamptz, next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error text, delivered_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS storeganise_delivery_due ON storeganise_deliveries(status,next_attempt_at);
CREATE TABLE IF NOT EXISTS storeganise_step_operations (
  session_id uuid NOT NULL REFERENCES pay_sessions(id), job_id text NOT NULL, step_id text NOT NULL,
  step_type text NOT NULL, status text NOT NULL DEFAULT 'started',
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(session_id,job_id,step_id)
);
CREATE TABLE IF NOT EXISTS pay_launch_links (
  token_hash text PRIMARY KEY, session_id uuid NOT NULL REFERENCES pay_sessions(id),
  expires_at timestamptz NOT NULL, consumed_at timestamptz, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS pay_launch_session ON pay_launch_links(session_id);
CREATE TABLE IF NOT EXISTS pay_customer_login_limits (
  key_hash text PRIMARY KEY, attempts integer NOT NULL, expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS pay_customer_login_expiry ON pay_customer_login_limits(expires_at);
CREATE TABLE IF NOT EXISTS pay_storeganise_bridge_grants (
  id uuid PRIMARY KEY, token_hash text UNIQUE NOT NULL, customer_id text NOT NULL, order_id text NOT NULL,
  api_origin text NOT NULL, environment text NOT NULL CHECK(environment IN ('sandbox','production')),
  expires_at timestamptz NOT NULL, client_hash text, lease_token uuid, lease_until timestamptz,
  session_id uuid REFERENCES pay_sessions(id), created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS pay_bridge_customer ON pay_storeganise_bridge_grants(api_origin,customer_id,expires_at);
CREATE TABLE IF NOT EXISTS pay_method_sessions (
  id uuid PRIMARY KEY, launch_hash text UNIQUE NOT NULL, access_hash text UNIQUE,
  customer_id text NOT NULL, site_id text NOT NULL, api_origin text NOT NULL,
  environment text NOT NULL, client_name text NOT NULL, return_url text NOT NULL,
  expires_at timestamptz NOT NULL, consumed_at timestamptz, capture_context text,
  status text NOT NULL DEFAULT 'open', method_id uuid, gateway_reference text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS pay_saved_methods (
  id uuid PRIMARY KEY, customer_id text NOT NULL, site_id text NOT NULL, api_origin text NOT NULL,
  environment text NOT NULL, gateway_token text NOT NULL, brand text NOT NULL,
  last4 varchar(4) NOT NULL, exp_month integer NOT NULL, exp_year integer NOT NULL,
  cardholder text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(api_origin,environment,customer_id,site_id,gateway_token)
);
ALTER TABLE pay_method_sessions ADD COLUMN IF NOT EXISTS registration_result jsonb;
ALTER TABLE pay_method_sessions ADD COLUMN IF NOT EXISTS registration_error text;
ALTER TABLE pay_method_sessions ADD COLUMN IF NOT EXISTS registration_diagnostic_id uuid;
CREATE TABLE IF NOT EXISTS pay_method_bridge_grants (
  id uuid PRIMARY KEY, token_hash text UNIQUE NOT NULL, customer_id text NOT NULL,
  site_id text NOT NULL, api_origin text NOT NULL, environment text NOT NULL,
  expires_at timestamptz NOT NULL, client_hash text, session_id uuid REFERENCES pay_method_sessions(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS pay_method_bridge_customer ON pay_method_bridge_grants(api_origin,customer_id,expires_at);
CREATE TABLE IF NOT EXISTS pay_invoice_bridge_grants (
  id uuid PRIMARY KEY, token_hash text UNIQUE NOT NULL, customer_id text NOT NULL,
  invoice_id text NOT NULL, invoice_ref text NOT NULL, site_id text NOT NULL,
  api_origin text NOT NULL, environment text NOT NULL CHECK(environment IN ('sandbox','production')),
  expires_at timestamptz NOT NULL, client_hash text, lease_token uuid, lease_until timestamptz,
  session_id uuid REFERENCES pay_sessions(id), created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS pay_invoice_bridge_customer ON pay_invoice_bridge_grants(api_origin,customer_id,expires_at);
CREATE TABLE IF NOT EXISTS pay_saved_card_contexts (
  id uuid PRIMARY KEY, session_id uuid NOT NULL REFERENCES pay_sessions(id),
  method_id uuid NOT NULL REFERENCES pay_saved_methods(id), capture_context text NOT NULL,
  amount numeric(14,2) NOT NULL, currency text NOT NULL,
  expires_at timestamptz NOT NULL, claimed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS pay_saved_card_context_session ON pay_saved_card_contexts(session_id,created_at);
`;
