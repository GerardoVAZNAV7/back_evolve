-- Registros pendientes: la cuenta real (users) se crea solo al confirmar el correo.
CREATE TABLE IF NOT EXISTS pending_registrations (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  name          text NOT NULL,
  timezone      text NOT NULL DEFAULT 'UTC',
  token_hash    text NOT NULL UNIQUE,
  expires_at    timestamptz NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS pending_registrations_expires_at_idx ON pending_registrations (expires_at);
