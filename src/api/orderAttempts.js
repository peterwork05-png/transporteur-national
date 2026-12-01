// Failed order attempts on the website.
//
// When someone starts the WooCommerce order form but it doesn't go through,
// WooCommerce leaves a blank "pending" order (no items, $0, no email). The app
// skips those, but we record each one here with the customer's internet address
// so we can:
//   1. alert the admins when the same person fails 3+ times within an hour
//   2. show a "Failed order attempts" list on the admin Orders page
// We learn who uses which internet address from their successful orders.
import pool from '../db/index.js';

const ALERT_WINDOW_MIN = 60;
const ALERT_AT = [3, 10];            // alert on the 3rd and 10th failed try in the window
const TZ = 'America/Toronto';

export async function ensureAttemptTables(client = pool) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS order_attempts (
      id          SERIAL PRIMARY KEY,
      wc_order_id INTEGER UNIQUE,
      ip          VARCHAR(64),
      user_agent  TEXT,
      created_at  TIMESTAMP DEFAULT NOW(),
      handled     BOOLEAN DEFAULT false
    )`);
  await client.query(`
    CREATE TABLE IF NOT EXISTS wc_customer_ips (
      ip        VARCHAR(64),
      email     VARCHAR(150),
      last_seen TIMESTAMP DEFAULT NOW(),
      PRIMARY KEY (ip, email)
    )`);
}

const wcDate = (order) => {
  const d = order.date_created_gmt ? new Date(order.date_created_gmt + 'Z') : null;
  return d && !isNaN(d) ? d : new Date();
};
const fmtTime = (d) => new Date(d).toLocaleString('fr-CA', { timeZone: TZ, hour: '2-digit', minute: '2-digit' });

// A real order: remember which email places orders from this internet address.
export async function rememberCustomerIp(order) {
  const ip = order.customer_ip_address;
  const email = String(order.billing?.email || '').trim().toLowerCase();
  if (!ip || !email) return;
  await pool.query(`
    INSERT INTO wc_customer_ips (ip, email, last_seen) VALUES ($1, $2, $3)
    ON CONFLICT (ip, email) DO UPDATE SET last_seen = GREATEST(wc_customer_ips.last_seen, EXCLUDED.last_seen)
  `, [ip, email, wcDate(order)]);
}

// Who probably uses this internet address (most recent successful orders first).
async function likelyCustomers(ip) {
  const { rows } = await pool.query(`
    SELECT w.email, c.name AS client_name
    FROM wc_customer_ips w
    LEFT JOIN LATERAL (SELECT name FROM clients WHERE LOWER(email) = w.email ORDER BY active DESC LIMIT 1) c ON true
    WHERE w.ip = $1 ORDER BY w.last_seen DESC LIMIT 3
  `, [ip]);
  return rows.map(r => ({ email: r.email, name: r.client_name || null }));
}

const describe = (people, ip) => people.length
  ? people.map(p => p.name ? `${p.name} (${p.email})` : p.email).join(' ou ')
  : `client inconnu (adresse ${ip})`;

// A blank attempt: record it, and alert the admins when someone keeps failing.
export async function recordBlankAttempt(order, { alert = true } = {}) {
  const ip = order.customer_ip_address || null;
  const { rowCount } = await pool.query(`
    INSERT INTO order_attempts (wc_order_id, ip, user_agent, created_at) VALUES ($1, $2, $3, $4)
    ON CONFLICT (wc_order_id) DO NOTHING
  `, [order.id || null, ip, order.customer_user_agent || null, wcDate(order)]);
  if (!rowCount || !ip || !alert) return;

  const { rows } = await pool.query(`
    SELECT COUNT(*)::int AS n, MIN(created_at) AS first, MAX(created_at) AS last
    FROM order_attempts
    WHERE ip = $1 AND NOT handled AND created_at > NOW() - INTERVAL '${ALERT_WINDOW_MIN} minutes'
  `, [ip]);
  const { n, first, last } = rows[0];
  if (!ALERT_AT.includes(n)) return;

  const who = describe(await likelyCustomers(ip), ip);
  const title = `⚠️ Commande échouée — ${n} essais`;
  const body = `${who} a essayé ${n} fois de passer une commande sans succès (${fmtTime(first)} – ${fmtTime(last)}). À contacter.`;
  console.log(`🚨 Failed order attempts: ${body}`);
  try {
    const { notifyAdmins } = await import('./pushNotifications.js');
    await notifyAdmins(title, body, { url: '/admin/orders' });
  } catch (e) { console.error('Attempt alert (push) error:', e.message); }
  // Also email the company Gmail inbox (same account the app already reads)
  if (process.env.GMAIL_USER && process.env.GMAIL_APP_PASSWORD) {
    try {
      const nodemailer = (await import('nodemailer')).default;
      const mailer = nodemailer.createTransport({ service: 'gmail',
        auth: { user: process.env.GMAIL_USER, pass: process.env.GMAIL_APP_PASSWORD } });
      await mailer.sendMail({
        from: `Transporteur National — Alertes <${process.env.GMAIL_USER}>`,
        to: process.env.GMAIL_USER,
        subject: title,
        text: `${body}\n\nCes tentatives apparaissent aussi sur la page Orders de l'application (encadré rouge).`,
      });
    } catch (e) { console.error('Attempt alert (email) error:', e.message); }
  }
}

// Grouped list for the admin Orders page.
export async function getAttemptGroups(hours = 72, includeHandled = false) {
  const { rows } = await pool.query(`
    SELECT ip, COUNT(*)::int AS count, MIN(created_at) AS first, MAX(created_at) AS last,
           ARRAY_AGG(wc_order_id ORDER BY wc_order_id) AS wc_order_ids, BOOL_AND(handled) AS handled
    FROM order_attempts
    WHERE created_at > NOW() - ($1 || ' hours')::interval ${includeHandled ? '' : 'AND NOT handled'}
    GROUP BY ip ORDER BY MAX(created_at) DESC
  `, [String(hours)]);
  for (const g of rows) g.likely = g.ip ? await likelyCustomers(g.ip) : [];
  return rows;
}

export async function markHandled(ip) {
  const { rowCount } = await pool.query(
    `UPDATE order_attempts SET handled = true WHERE ${ip ? 'ip = $1' : 'ip IS NULL'} AND NOT handled`,
    ip ? [ip] : []);
  return rowCount;
}
