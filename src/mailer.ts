import { config } from './config.js';

interface Email {
  to: string;
  subject: string;
  text: string;
}

/** "Evolve <no-reply@dominio.com>" → { name: "Evolve", email: "no-reply@dominio.com" }. */
export function parseSender(from: string): { name?: string; email: string } {
  const match = from.match(/^\s*(.*?)\s*<\s*([^>]+?)\s*>\s*$/);
  const rawName = match?.[1];
  const address = match?.[2];
  if (address === undefined) return { email: from.trim() };
  const name = (rawName ?? '').replace(/^"|"$/g, '').trim();
  return name ? { name, email: address } : { email: address };
}

/**
 * Envía con Brevo si hay BREVO_API_KEY (gratis, 300 correos al día, remitente verificado
 * sin dominio propio); si no, con Resend si hay RESEND_API_KEY. Sin ninguna clave se
 * escribe el correo en el log, que alcanza para desarrollo local.
 */
export async function sendEmail(email: Email): Promise<void> {
  if (config.brevoApiKey) return sendWithBrevo(email);
  if (config.resendApiKey) return sendWithResend(email);
  console.warn(`[mail] Sin BREVO_API_KEY ni RESEND_API_KEY. Para ${email.to}: ${email.subject}\n${email.text}`);
}

async function sendWithBrevo({ to, subject, text }: Email): Promise<void> {
  const response = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      'api-key': config.brevoApiKey,
      accept: 'application/json',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      sender: parseSender(config.mailFrom),
      to: [{ email: to }],
      subject,
      textContent: text,
    }),
    signal: AbortSignal.timeout(10_000),
  });

  if (!response.ok) {
    throw new Error(`Brevo respondió ${response.status}: ${await response.text()}`);
  }
}

async function sendWithResend({ to, subject, text }: Email): Promise<void> {
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${config.resendApiKey}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ from: config.mailFrom, to, subject, text }),
    signal: AbortSignal.timeout(10_000),
  });

  if (!response.ok) {
    throw new Error(`Resend respondió ${response.status}: ${await response.text()}`);
  }
}

export function sendVerificationEmail(to: string, verifyUrl: string): Promise<void> {
  return sendEmail({
    to,
    subject: 'Confirma tu correo en Evolve',
    text: [
      'Abre este enlace para confirmar tu correo y crear tu cuenta (vence en 24 horas):',
      verifyUrl,
      '',
      'Si no te registraste en Evolve, ignora este mensaje.',
    ].join('\n'),
  });
}

export function sendPasswordResetEmail(to: string, resetUrl: string): Promise<void> {
  return sendEmail({
    to,
    subject: 'Recupera tu contraseña de Evolve',
    text: [
      'Abre este enlace para elegir una nueva contraseña (vence en 30 minutos):',
      resetUrl,
      '',
      'Si no lo pediste, ignora este mensaje: tu contraseña sigue igual.',
    ].join('\n'),
  });
}
