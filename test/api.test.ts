import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

const databaseUrl = process.env.TEST_DATABASE_URL;

if (!databaseUrl) {
  test('API end-to-end (omitida: falta TEST_DATABASE_URL)', { skip: true }, () => {});
} else {
  process.env.DATABASE_URL = databaseUrl;
  process.env.NODE_ENV = 'test';
  process.env.AUTH_RATE_LIMIT = '1000';
  process.env.JWT_SECRET = 'test-secret-with-at-least-32-characters';

  const POLICY = '2026-11-25';

  const { app } = await import('../src/app.js');
  const { runMigrations } = await import('../src/migrate.js');
  const { query, closePool } = await import('../src/db.js');

  await runMigrations();

  const server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  test.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await closePool();
  });

  async function api(
    path: string,
    init: { method?: string; token?: string; body?: unknown } = {}
  ): Promise<{ status: number; body: any }> {
    const headers: Record<string, string> = {};
    if (init.token) {
      headers.authorization = `Bearer ${init.token}`;
    }
    if (init.body !== undefined) {
      headers['content-type'] = 'application/json';
    }
    const res = await fetch(`${base}${path}`, {
      method: init.method ?? 'GET',
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }

  // Registro + confirmación de correo (el token de debug solo existe fuera de producción).
  async function registerVerified(email: string, password: string, name: string) {
    const pending = await api('/api/v1/auth/register', {
      method: 'POST',
      body: { email, password, name, timezone: 'UTC', privacyPolicyVersion: POLICY },
    });
    assert.equal(pending.status, 202);
    const verified = await api('/api/v1/auth/verify-email', {
      method: 'POST',
      body: { token: pending.body.debugVerificationToken },
    });
    assert.equal(verified.status, 201);
    return verified;
  }

  test('registro exige confirmar el correo antes de crear la cuenta', async () => {
    const email = `verify-${Date.now()}@evolve.test`;
    const password = 'contraseña-de-prueba';

    const pending = await api('/api/v1/auth/register', {
      method: 'POST',
      body: { email, password, name: 'Verif', privacyPolicyVersion: POLICY },
    });
    assert.equal(pending.status, 202);
    assert.equal(pending.body.accessToken, undefined);
    assert.ok(pending.body.debugVerificationToken);

    const users = await query('SELECT 1 FROM users WHERE email = $1', [email]);
    assert.equal(users.rows.length, 0);
    const early = await api('/api/v1/auth/login', { method: 'POST', body: { email, password } });
    assert.equal(early.status, 401);

    const resent = await api('/api/v1/auth/resend-verification', {
      method: 'POST',
      body: { email },
    });
    assert.equal(resent.status, 202);
    const newToken: string = resent.body.debugVerificationToken;
    assert.ok(newToken && newToken !== pending.body.debugVerificationToken);

    const oldToken = await api('/api/v1/auth/verify-email', {
      method: 'POST',
      body: { token: pending.body.debugVerificationToken },
    });
    assert.equal(oldToken.status, 400);
    assert.equal(oldToken.body.error.code, 'INVALID_VERIFICATION_TOKEN');

    const verified = await api('/api/v1/auth/verify-email', {
      method: 'POST',
      body: { token: newToken },
    });
    assert.equal(verified.status, 201);
    assert.ok(verified.body.accessToken && verified.body.refreshToken);
    assert.equal(verified.body.user.email, email);

    const reuse = await api('/api/v1/auth/verify-email', { method: 'POST', body: { token: newToken } });
    assert.equal(reuse.status, 400);

    const login = await api('/api/v1/auth/login', { method: 'POST', body: { email, password } });
    assert.equal(login.status, 200);

    const taken = await api('/api/v1/auth/register', {
      method: 'POST',
      body: { email, password, name: 'Verif', privacyPolicyVersion: POLICY },
    });
    assert.equal(taken.status, 409);

    // Páginas web de los enlaces del correo.
    const pending2 = await api('/api/v1/auth/register', {
      method: 'POST',
      body: { email: `web-${email}`, password, name: 'Web', privacyPolicyVersion: POLICY },
    });
    const page = await fetch(
      `${base}/auth/verify-email?token=${encodeURIComponent(pending2.body.debugVerificationToken)}`
    );
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Correo confirmado/);
    const badPage = await fetch(`${base}/auth/verify-email?token=${'x'.repeat(30)}`);
    assert.equal(badPage.status, 400);

    const forgot = await api('/api/v1/auth/forgot-password', { method: 'POST', body: { email } });
    const form = await fetch(`${base}/auth/reset-password`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: forgot.body.debugResetToken, password: 'otra-contraseña-123' }),
    });
    assert.equal(form.status, 200);
    const relogin = await api('/api/v1/auth/login', {
      method: 'POST',
      body: { email, password: 'otra-contraseña-123' },
    });
    assert.equal(relogin.status, 200);

    await query('DELETE FROM users WHERE email = ANY($1)', [[email, `web-${email}`]]);
  });

  test('flujo completo: registro, plan, entrenamiento y progreso', async () => {
    const email = `api-${Date.now()}@evolve.test`;
    const password = 'contraseña-de-prueba';

    const register = await registerVerified(email, password, 'Test');
    const accessToken: string = register.body.accessToken;
    const refreshToken: string = register.body.refreshToken;
    assert.ok(accessToken && refreshToken);
    assert.equal(register.body.user.email, email);

    const duplicate = await api('/api/v1/auth/register', {
      method: 'POST',
      body: { email, password, name: 'Test', privacyPolicyVersion: POLICY },
    });
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.body.error.code, 'EMAIL_TAKEN');

    const profile = await api('/api/v1/profile', { token: accessToken });
    assert.equal(profile.status, 200);
    assert.equal(profile.body.data.email, email);

    const patched = await api('/api/v1/profile', {
      method: 'PATCH',
      token: accessToken,
      body: { weightKg: 80, goal: 'Fuerza' },
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.body.data.weightKg, 80);
    assert.equal(patched.body.data.goal, 'Fuerza');

    const catalog = await api('/api/v1/exercises?limit=2');
    assert.equal(catalog.status, 200);
    assert.equal(catalog.body.data.length, 2);
    const [first, second] = catalog.body.data;

    const detail = await api(`/api/v1/exercises/${first.id}?lang=es`);
    assert.equal(detail.status, 200);
    assert.ok(detail.body.data.instructions.length > 0);

    const utcDay = new Date().getUTCDay();
    const weekday = utcDay === 0 ? 7 : utcDay;

    const createdPlan = await api('/api/v1/plans', {
      method: 'POST',
      token: accessToken,
      body: {
        name: 'Plan de prueba',
        goal: 'Hipertrofia',
        days: [
          {
            weekday,
            name: 'Hoy',
            exercises: [
              { exerciseId: first.id, sets: 3, reps: '8-12', restSeconds: 90 },
              { exerciseId: second.id, sets: 3, reps: '10' },
            ],
          },
        ],
      },
    });
    assert.equal(createdPlan.status, 201);
    assert.equal(createdPlan.body.data.isActive, true);
    assert.equal(createdPlan.body.data.days[0].exercises.length, 2);

    const plans = await api('/api/v1/plans', { token: accessToken });
    assert.equal(plans.body.data.length, 1);
    assert.equal(plans.body.data[0].exerciseCount, 2);

    const today = await api('/api/v1/workouts/today', { token: accessToken });
    assert.equal(today.status, 200);
    assert.equal(today.body.data.dayName, 'Hoy');
    assert.equal(today.body.data.exercises.length, 2);

    const started = await api('/api/v1/workouts', {
      method: 'POST',
      token: accessToken,
      body: {},
    });
    assert.equal(started.status, 201);
    const workoutId: string = started.body.data.id;

    const secondStart = await api('/api/v1/workouts', {
      method: 'POST',
      token: accessToken,
      body: {},
    });
    assert.equal(secondStart.status, 409);
    assert.equal(secondStart.body.error.code, 'WORKOUT_IN_PROGRESS');

    const set1 = await api(`/api/v1/workouts/${workoutId}/sets`, {
      method: 'POST',
      token: accessToken,
      body: { exerciseId: first.id, setNumber: 1, weightKg: 50, reps: 10 },
    });
    assert.equal(set1.status, 200);
    assert.equal(set1.body.data.weightKg, 50);

    const set2 = await api(`/api/v1/workouts/${workoutId}/sets`, {
      method: 'POST',
      token: accessToken,
      body: { exerciseId: first.id, setNumber: 2, weightKg: 40, reps: 10 },
    });
    assert.equal(set2.status, 200);

    const corrected = await api(`/api/v1/workouts/${workoutId}/sets`, {
      method: 'POST',
      token: accessToken,
      body: { exerciseId: first.id, setNumber: 1, weightKg: 55, reps: 10 },
    });
    assert.equal(corrected.body.data.weightKg, 55);

    const finished = await api(`/api/v1/workouts/${workoutId}/finish`, {
      method: 'POST',
      token: accessToken,
    });
    assert.equal(finished.status, 200);
    assert.ok(finished.body.data.finishedAt);

    const setAfterFinish = await api(`/api/v1/workouts/${workoutId}/sets`, {
      method: 'POST',
      token: accessToken,
      body: { exerciseId: first.id, setNumber: 3, weightKg: 60, reps: 5 },
    });
    assert.equal(setAfterFinish.status, 409);

    const history = await api('/api/v1/workouts', { token: accessToken });
    assert.equal(history.body.data.length, 1);
    assert.equal(history.body.data[0].setCount, 2);
    assert.equal(history.body.data[0].volumeKg, 950);

    const workoutDetail = await api(`/api/v1/workouts/${workoutId}`, {
      token: accessToken,
    });
    assert.equal(workoutDetail.body.data.sets.length, 2);

    const summary = await api('/api/v1/progress/summary', { token: accessToken });
    assert.equal(summary.status, 200);
    assert.equal(summary.body.data.workoutsThisWeek, 1);
    assert.equal(summary.body.data.weeklyVolumeKg, 950);
    assert.equal(summary.body.data.streakDays, 1);

    const volume = await api('/api/v1/progress/volume', { token: accessToken });
    assert.equal(volume.body.data.length, 7);
    assert.equal(
      volume.body.data.reduce((total: number, day: any) => total + day.kg, 0),
      950
    );

    const records = await api('/api/v1/progress/records', { token: accessToken });
    assert.equal(records.body.data[0].exerciseId, first.id);
    assert.equal(records.body.data[0].weightKg, 55);

    const refreshed = await api('/api/v1/auth/refresh', {
      method: 'POST',
      body: { refreshToken },
    });
    assert.equal(refreshed.status, 200);
    assert.notEqual(refreshed.body.refreshToken, refreshToken);

    const reuse = await api('/api/v1/auth/refresh', {
      method: 'POST',
      body: { refreshToken },
    });
    assert.equal(reuse.status, 401);
    assert.equal(reuse.body.error.code, 'REFRESH_TOKEN_REUSED');

    const familyRevoked = await api('/api/v1/auth/refresh', {
      method: 'POST',
      body: { refreshToken: refreshed.body.refreshToken },
    });
    assert.equal(familyRevoked.status, 401);

    const logout = await api('/api/v1/auth/logout', {
      method: 'POST',
      body: { refreshToken: refreshed.body.refreshToken },
    });
    assert.equal(logout.status, 204);

    const afterLogout = await api('/api/v1/auth/refresh', {
      method: 'POST',
      body: { refreshToken: refreshed.body.refreshToken },
    });
    assert.equal(afterLogout.status, 401);

    const unauthorized = await api('/api/v1/plans');
    assert.equal(unauthorized.status, 401);

    const sessionLogin = await api('/api/v1/auth/login', {
      method: 'POST',
      body: { email, password },
    });
    assert.equal(sessionLogin.status, 200);

    const sessions = await api('/api/v1/auth/sessions', {
      token: sessionLogin.body.accessToken,
    });
    assert.equal(sessions.status, 200);
    assert.equal(sessions.body.data.length, 1);
    const sessionId: string = sessions.body.data[0].id;

    const removedSession = await api(`/api/v1/auth/sessions/${sessionId}`, {
      method: 'DELETE',
      token: sessionLogin.body.accessToken,
    });
    assert.equal(removedSession.status, 204);

    const revokedSession = await api('/api/v1/auth/refresh', {
      method: 'POST',
      body: { refreshToken: sessionLogin.body.refreshToken },
    });
    assert.equal(revokedSession.status, 401);

    const missingSession = await api(`/api/v1/auth/sessions/${sessionId}`, {
      method: 'DELETE',
      token: sessionLogin.body.accessToken,
    });
    assert.equal(missingSession.status, 404);

    const forgot = await api('/api/v1/auth/forgot-password', {
      method: 'POST',
      body: { email },
    });
    assert.equal(forgot.status, 202);
    assert.ok(forgot.body.debugResetToken);

    const unknownEmail = await api('/api/v1/auth/forgot-password', {
      method: 'POST',
      body: { email: `nadie-${Date.now()}@evolve.test` },
    });
    assert.equal(unknownEmail.status, 202);
    assert.equal(unknownEmail.body.debugResetToken, undefined);

    const newPassword = 'otra-contraseña-123';
    const reset = await api('/api/v1/auth/reset-password', {
      method: 'POST',
      body: { token: forgot.body.debugResetToken, password: newPassword },
    });
    assert.equal(reset.status, 204);

    const oldPasswordLogin = await api('/api/v1/auth/login', {
      method: 'POST',
      body: { email, password },
    });
    assert.equal(oldPasswordLogin.status, 401);

    const newPasswordLogin = await api('/api/v1/auth/login', {
      method: 'POST',
      body: { email, password: newPassword },
    });
    assert.equal(newPasswordLogin.status, 200);

    const resetReuse = await api('/api/v1/auth/reset-password', {
      method: 'POST',
      body: { token: forgot.body.debugResetToken, password: 'tercera-contraseña-123' },
    });
    assert.equal(resetReuse.status, 400);
    assert.equal(resetReuse.body.error.code, 'INVALID_RESET_TOKEN');

    await query('DELETE FROM users WHERE email = $1', [email]);
  });
  test('aceptación de la política de privacidad', async () => {
    const email = `privacy-${Date.now()}@evolve.test`;
    const password = 'contraseña-de-prueba';

    const missing = await api('/api/v1/auth/register', {
      method: 'POST',
      body: { email, password, name: 'Priv' },
    });
    assert.equal(missing.status, 400);
    assert.equal(missing.body.error.code, 'VALIDATION_ERROR');
    const blank = await api('/api/v1/auth/register', {
      method: 'POST',
      body: { email, password, name: 'Priv', privacyPolicyVersion: '  ' },
    });
    assert.equal(blank.status, 400);

    const register = await registerVerified(email, password, 'Priv');
    const accessToken: string = register.body.accessToken;
    assert.equal(register.body.user.privacyPolicyVersion, POLICY);
    assert.ok(register.body.user.privacyAcceptedAt);

    const login = await api('/api/v1/auth/login', { method: 'POST', body: { email, password } });
    assert.equal(login.body.user.privacyPolicyVersion, POLICY);

    const consent = await api('/api/v1/profile/privacy-consent', {
      method: 'POST',
      token: accessToken,
      body: { version: '2026-12-01' },
    });
    assert.equal(consent.status, 200);
    assert.equal(consent.body.data.privacyPolicyVersion, '2026-12-01');

    const profile = await api('/api/v1/profile', { token: accessToken });
    assert.equal(profile.body.data.privacyPolicyVersion, '2026-12-01');
    assert.ok(profile.body.data.privacyAcceptedAt);

    const noToken = await api('/api/v1/profile/privacy-consent', {
      method: 'POST',
      body: { version: POLICY },
    });
    assert.equal(noToken.status, 401);
    const empty = await api('/api/v1/profile/privacy-consent', {
      method: 'POST',
      token: accessToken,
      body: {},
    });
    assert.equal(empty.status, 400);

    await query('DELETE FROM users WHERE email = $1', [email]);
  });

  test('DELETE /profile borra la cuenta y sus datos', async () => {
    const email = `del-${Date.now()}@evolve.test`;
    const register = await registerVerified(email, 'contraseña-de-prueba', 'Del');
    const { accessToken, refreshToken } = register.body;
    const userId: string = register.body.user.id;

    const catalog = await api('/api/v1/exercises?limit=1');
    const plan = await api('/api/v1/plans', {
      method: 'POST',
      token: accessToken,
      body: {
        name: 'Plan',
        days: [{ weekday: 1, name: 'Dia', exercises: [{ exerciseId: catalog.body.data[0].id, sets: 3, reps: '10' }] }],
      },
    });
    assert.equal(plan.status, 201);

    assert.equal((await api('/api/v1/profile', { method: 'DELETE' })).status, 401);

    const del = await api('/api/v1/profile', { method: 'DELETE', token: accessToken });
    assert.equal(del.status, 204);

    assert.equal((await api('/api/v1/profile', { token: accessToken })).status, 404);
    const refreshed = await api('/api/v1/auth/refresh', { method: 'POST', body: { refreshToken } });
    assert.equal(refreshed.status, 401);

    for (const table of ['plans', 'workouts', 'refresh_tokens']) {
      const rows = await query(`SELECT 1 FROM ${table} WHERE user_id = $1`, [userId]);
      assert.equal(rows.rows.length, 0, table);
    }
  });
}
