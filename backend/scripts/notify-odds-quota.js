'use strict';

const { createHash } = require('node:crypto');

const provider = 'odds_api';
const resendEndpoint = 'https://api.resend.com/emails';
// Resend keeps idempotency keys for 24 hours. Never retry an ambiguous old send.
const retryWindowMs = 23 * 60 * 60 * 1000;
const digest = value => createHash('sha256').update(value).digest('hex');
const issue = code => Object.assign(new Error(code), { code });
const instant = (value, since, until) => {
  const time = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(time) && time >= since && time <= until ? time : null;
};

async function detectExhaustion(client, accountScope, now) {
  const nowMs = now.getTime();
  const month = now.toISOString().slice(0, 7);
  const start = month + '-01T00:00:00.000Z';
  const end = now.toISOString();
  const args = [provider, accountScope, month];
  const [budget, exhausted] = await Promise.all([
    client.execute({ sql: 'SELECT measured_remaining, header_observed_at FROM smart_odds_budgets WHERE provider=? AND account_scope=? AND month=?', args }),
    client.execute({ sql: `SELECT s.finished_at FROM smart_odds_requests r
      JOIN smart_odds_results s ON s.request_id = r.id
      WHERE r.provider=? AND r.account_scope=? AND r.month=?
        AND s.error_code='odds_credit_budget_exhausted'
        AND julianday(s.finished_at) BETWEEN julianday(?) AND julianday(?)
      ORDER BY julianday(s.finished_at) DESC LIMIT 1`, args: [...args, start, end] }),
  ]);
  const row = budget.rows[0];
  const observed = instant(row?.header_observed_at, Date.parse(start), nowMs);
  const rejected = instant(exhausted.rows[0]?.finished_at, Date.parse(start), nowMs);
  if (observed !== null && row.measured_remaining !== null && Number(row.measured_remaining) === 0) {
    return { month, exhausted: true };
  }
  return { month, exhausted: rejected !== null && (observed === null || row.measured_remaining === null || rejected > observed) };
}

async function notifyOddsQuota(client, { accountScope, apiKey, from, to, now = new Date(), fetchImpl = fetch }) {
  if (!/^[A-Za-z0-9_.:-]{1,120}$/.test(accountScope) || !apiKey || !from || !to
    || /[\r\n]/.test(from) || !/^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(to)) {
    throw issue('odds_email_configuration_invalid');
  }
  const { month, exhausted } = await detectExhaustion(client, accountScope, now);
  if (!exhausted) return { status: 'not_exhausted' };
  const recipient = to.toLowerCase();
  const keys = [provider, accountScope, month, digest(recipient)];
  const payload = JSON.stringify({
    from, to: [recipient], subject: 'FootPredictor: crediti The Odds API esauriti',
    text: `The Odds API ha segnalato che i crediti sono esauriti per l’account ${accountScope} (ciclo ${month}). Le quote già salvate restano consultabili; controlla la disponibilità nel pannello del provider.`,
  });
  const payloadHash = digest(payload);
  const timestamp = now.toISOString();
  await client.execute({ sql: `INSERT OR IGNORE INTO odds_quota_email_outbox
    (provider, account_scope, month, recipient_key, payload_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)`, args: [...keys, payloadHash, timestamp] });
  const { rows } = await client.execute({ sql: `SELECT payload_hash, created_at, sent_at FROM odds_quota_email_outbox
    WHERE provider=? AND account_scope=? AND month=? AND recipient_key=?`, args: keys });
  const record = rows[0];
  if (!record) throw issue('odds_email_outbox_missing');
  if (record.sent_at) return { status: 'already_sent' };
  if (record.payload_hash !== payloadHash) throw issue('odds_email_configuration_changed');
  const start = instant(record.created_at, now.getTime() - retryWindowMs + 1, now.getTime());
  if (start === null) throw issue('odds_email_retry_window_expired');

  let response;
  try {
    response = await fetchImpl(resendEndpoint, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json',
        'Idempotency-Key': 'footpredictor-quota/' + digest(JSON.stringify(keys)) },
      body: payload,
    });
  } catch {
    throw issue('odds_email_transport_failed');
  }
  if (!response.ok) throw issue('odds_email_transport_rejected');
  const result = await response.json().catch(() => null);
  if (typeof result?.id !== 'string' || !result.id) throw issue('odds_email_transport_unconfirmed');
  await client.execute({ sql: `UPDATE odds_quota_email_outbox SET sent_at=COALESCE(sent_at, ?)
    WHERE provider=? AND account_scope=? AND month=? AND recipient_key=?`, args: [timestamp, ...keys] });
  return { status: 'accepted' };
}

async function main() {
  const env = process.env;
  if (env.ODDS_QUOTA_EMAIL_ENABLED !== 'true') return;
  if (!env.TURSO_DATABASE_URL || !env.TURSO_AUTH_TOKEN) throw issue('odds_email_database_missing');
  const { createClient } = require('@libsql/client');
  const client = createClient({ url: env.TURSO_DATABASE_URL, authToken: env.TURSO_AUTH_TOKEN });
  try {
    const recipients = [...new Set((env.ODDS_QUOTA_EMAIL_TO ?? '').split(',').map(value => value.trim().toLowerCase()).filter(Boolean))];
    if (recipients.length === 0 || recipients.length > 2
      || recipients.some(value => !/^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(value))) {
      throw issue('odds_email_configuration_invalid');
    }
    const statuses = {};
    let failed = false;
    for (const to of recipients) {
      for (let attempt = 0; ; attempt++) {
        try {
          const result = await notifyOddsQuota(client, {
            accountScope: env.ODDS_API_ACCOUNT_SCOPE?.trim() || 'primary',
            apiKey: env.ODDS_QUOTA_RESEND_API_KEY?.trim(), from: env.ODDS_QUOTA_EMAIL_FROM?.trim(), to,
          });
          statuses[result.status] = (statuses[result.status] ?? 0) + 1;
          break;
        } catch (error) {
          if (attempt === 2 || !['odds_email_transport_failed', 'odds_email_transport_rejected', 'odds_email_transport_unconfirmed'].includes(error?.code)) {
            failed = true;
            const code = typeof error?.code === 'string' && /^odds_email_[a-z_]+$/.test(error.code) ? error.code : 'odds_email_check_failed';
            statuses[code] = (statuses[code] ?? 0) + 1;
            break;
          }
          await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)));
        }
      }
    }
    console.log('Odds quota email: ' + JSON.stringify(statuses));
    if (failed) process.exitCode = 1;
  } finally { client.close(); }
}

module.exports = { notifyOddsQuota };
if (require.main === module) main().catch(error => {
  // Do not log response content, recipients, or connection configuration.
  console.error(typeof error?.code === 'string' && /^odds_email_[a-z_]+$/.test(error.code)
    ? error.code : 'odds_email_check_failed');
  process.exitCode = 1;
});
