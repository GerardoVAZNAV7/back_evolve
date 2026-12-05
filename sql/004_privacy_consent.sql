-- Constancia de aceptación de la política de privacidad.
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS privacy_policy_version text,
  ADD COLUMN IF NOT EXISTS privacy_accepted_at    timestamptz;

-- La versión se acepta al registrarse, antes de que exista el usuario.
ALTER TABLE pending_registrations
  ADD COLUMN IF NOT EXISTS privacy_policy_version text,
  ADD COLUMN IF NOT EXISTS privacy_accepted_at    timestamptz;
