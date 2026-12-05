import express, { Router } from 'express';
import { hashPassword, hashToken } from '../auth.js';
import { withTransaction } from '../db.js';
import { HttpError } from '../errors.js';
import { authLimiter } from '../rateLimit.js';
import { resetPasswordSchema, verifyEmailSchema } from '../schemas.js';
import { confirmRegistration } from './auth.js';

// Páginas HTML a las que llegan los enlaces de los correos. No requieren deep links:
// funcionan desde cualquier cliente de correo y el usuario vuelve a la app a iniciar sesión.
const router = Router();

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="es"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${escapeHtml(title)} · Evolve</title>
<style>
body{font-family:system-ui,sans-serif;background:#0f1115;color:#f2f2f2;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;padding:16px}
main{max-width:420px;width:100%;background:#1a1d24;border-radius:12px;padding:28px}
h1{font-size:1.3rem;margin-top:0}
input{width:100%;box-sizing:border-box;padding:10px;margin:6px 0 14px;border-radius:8px;border:1px solid #3a3f4b;background:#0f1115;color:#fff}
button{width:100%;padding:12px;border:0;border-radius:8px;background:#ff5a1f;color:#fff;font-weight:600;cursor:pointer}
.err{color:#ff8a80}
</style></head><body><main><h1>${escapeHtml(title)}</h1>${body}</main></body></html>`;
}

function send(res: express.Response, status: number, html: string): void {
  res.status(status).set('Cache-Control', 'no-store').type('html').send(html);
}

router.get('/verify-email', authLimiter, async (req, res) => {
  try {
    const parsed = verifyEmailSchema.safeParse({ token: req.query.token });
    if (!parsed.success) {
      throw new HttpError(400, 'INVALID_VERIFICATION_TOKEN', 'El enlace es inválido o expiró');
    }
    await confirmRegistration(parsed.data.token);
    send(
      res,
      200,
      page('Correo confirmado', '<p>Tu cuenta quedó creada. Vuelve a la app de Evolve e inicia sesión.</p>')
    );
  } catch (error) {
    if (error instanceof HttpError) {
      send(
        res,
        error.status,
        page(
          'No se pudo confirmar',
          `<p class="err">${escapeHtml(error.message)}</p><p>Pide un nuevo correo de confirmación desde la app.</p>`
        )
      );
      return;
    }
    throw error;
  }
});

function resetForm(token: string, error?: string): string {
  return `${error ? `<p class="err">${escapeHtml(error)}</p>` : ''}
<form method="post" action="/auth/reset-password">
<input type="hidden" name="token" value="${escapeHtml(token)}">
<label>Nueva contraseña (mínimo 8 caracteres)
<input type="password" name="password" minlength="8" maxlength="128" required autocomplete="new-password"></label>
<button type="submit">Cambiar contraseña</button></form>`;
}

router.get('/reset-password', (req, res) => {
  const token = typeof req.query.token === 'string' ? req.query.token : '';
  send(res, 200, page('Nueva contraseña', resetForm(token)));
});

router.post(
  '/reset-password',
  authLimiter,
  express.urlencoded({ extended: false, limit: '10kb' }),
  async (req, res) => {
    const token = typeof req.body?.token === 'string' ? req.body.token : '';
    const parsed = resetPasswordSchema.safeParse(req.body);
    if (!parsed.success) {
      send(
        res,
        400,
        page('Nueva contraseña', resetForm(token, 'La contraseña debe tener entre 8 y 128 caracteres.'))
      );
      return;
    }
    const passwordHash = await hashPassword(parsed.data.password);
    try {
      await withTransaction(async (client) => {
        const result = await client.query<{ user_id: string }>(
          `SELECT user_id FROM password_reset_tokens
           WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()
           FOR UPDATE`,
          [hashToken(parsed.data.token)]
        );
        const reset = result.rows[0];
        if (!reset) {
          throw new HttpError(400, 'INVALID_RESET_TOKEN', 'El enlace es inválido o expiró');
        }
        await client.query(
          'UPDATE users SET password_hash = $1, updated_at = now() WHERE id = $2',
          [passwordHash, reset.user_id]
        );
        await client.query(
          'UPDATE password_reset_tokens SET used_at = now() WHERE user_id = $1 AND used_at IS NULL',
          [reset.user_id]
        );
        await client.query(
          'UPDATE refresh_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL',
          [reset.user_id]
        );
      });
    } catch (error) {
      if (error instanceof HttpError) {
        send(
          res,
          error.status,
          page(
            'No se pudo cambiar',
            `<p class="err">${escapeHtml(error.message)}</p><p>Solicita un nuevo enlace desde la app.</p>`
          )
        );
        return;
      }
      throw error;
    }
    send(
      res,
      200,
      page('Contraseña actualizada', '<p>Ya puedes iniciar sesión en la app con tu nueva contraseña.</p>')
    );
  }
);

export const webRouter = router;
