import express from 'express';
import pool from '../db/index.js';
import { isUapClient } from './uapStores.js';
import { rememberCustomerIp, recordBlankAttempt, getAttemptGroups, markHandled } from './orderAttempts.js';

const router = express.Router();

// ── ORDERS ──────────────────────────────────────────────

// Clean all orders
router.delete('/orders/clean', async (req, res) => {
  try {
    await pool.query('DELETE FROM orders');
    res.json({ success: true, message: 'All orders deleted' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Search orders
router.get('/orders/search', async (req, res) => {
  try {
    const { q, client_group } = req.query;
    if (!q) return res.json([]);
    const search = `%${q}%`;

    let query = `
      SELECT o.*, c.name as client_name, d.name as driver_name
      FROM orders o
      LEFT JOIN clients c ON o.client_id = c.id
      LEFT JOIN drivers d ON o.driver_id = d.id
      WHERE o.id ILIKE $1
    `;
    const params = [search];

    // If client_group provided, restrict to their orders only
    if (client_group) {
      params.push(client_group);
      query += ` AND c.client_group = $${params.length}`;
    }

    query += ' ORDER BY o.date DESC, o.created_at DESC LIMIT 20';

    const { rows } = await pool.query(query, params);
    res.json(rows);
  } catch(err) { res.status(500).json({ error: err.message }); }
});

// ── ROUTE PROGRESS ───────────────────────────────────────

// Load today's route progress
router.get('/routes/progress', async (req, res) => {
  try {
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Toronto' });

    // Add missing columns if needed
    await pool.query(`ALTER TABLE route_days ADD COLUMN IF NOT EXISTS stop_status JSONB`);
    await pool.query(`ALTER TABLE route_days ADD COLUMN IF NOT EXISTS arrivals JSONB`);
    await pool.query(`ALTER TABLE route_days ADD COLUMN IF NOT EXISTS start_time VARCHAR(20)`);
    await pool.query(`ALTER TABLE route_days ADD COLUMN IF NOT EXISTS done BOOLEAN DEFAULT FALSE`);
    await pool.query(`ALTER TABLE route_days ADD COLUMN IF NOT EXISTS started BOOLEAN DEFAULT FALSE`);

    const { rows } = await pool.query(
      `SELECT route, started, start_time, holiday, done, stop_status, arrivals 
       FROM route_days WHERE date = $1`,
      [today]
    );
    const result = {};
    for (const row of rows) {
      result[row.route] = {
        started:    row.started   || false,
        startTime:  row.start_time|| null,
        holiday:    row.holiday   || false,
        done:       row.done      || false,
        stopStatus: row.stop_status || (row.route === 'ontario' ? new Array(15).fill(null) : new Array(10).fill(null)),
        arrivals:   row.arrivals  || (row.route === 'ontario' ? new Array(15).fill(null) : new Array(10).fill(null)),
      };
    }
    res.json(result);
  } catch(err) { res.status(500).json({ error: err.message }); }
});

// Save route progress
router.post('/routes/:route/progress', async (req, res) => {
  try {
    const { route } = req.params;
    const { started, startTime, holiday, done, stopStatus, arrivals } = req.body;
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Toronto' });

    await pool.query(`ALTER TABLE route_days ADD COLUMN IF NOT EXISTS stop_status JSONB`);
    await pool.query(`ALTER TABLE route_days ADD COLUMN IF NOT EXISTS arrivals JSONB`);
    await pool.query(`ALTER TABLE route_days ADD COLUMN IF NOT EXISTS start_time VARCHAR(20)`);
    await pool.query(`ALTER TABLE route_days ADD COLUMN IF NOT EXISTS done BOOLEAN DEFAULT FALSE`);
    await pool.query(`ALTER TABLE route_days ADD COLUMN IF NOT EXISTS started BOOLEAN DEFAULT FALSE`);

    await pool.query(`
      INSERT INTO route_days (route, date, started, start_time, holiday, done, stop_status, arrivals)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      ON CONFLICT (route, date) DO UPDATE SET
        started     = EXCLUDED.started,
        start_time  = EXCLUDED.start_time,
        holiday     = EXCLUDED.holiday,
        done        = EXCLUDED.done,
        stop_status = EXCLUDED.stop_status,
        arrivals    = EXCLUDED.arrivals
    `, [route, today, started, startTime, holiday, done,
        JSON.stringify(stopStatus), JSON.stringify(arrivals)]);
    res.json({ success: true });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

// Reset route for today
router.post('/routes/:route/reset', async (req, res) => {
  try {
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Toronto' });
    await pool.query(
      `DELETE FROM route_days WHERE route = $1 AND date = $2`,
      [req.params.route, today]
    );
    res.json({ success: true });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

// Get all orders
router.get('/orders', async (req, res) => {
  try {
    const { date, driver_id, client_id, days, date_from, date_to, all } = req.query;
    let query = `
      SELECT o.*,
             c.name as client_name, c.address as client_address,
             c.email as client_email,
             d.name as driver_name, d.initials as driver_initials, d.color as driver_color
      FROM orders o
      LEFT JOIN clients c ON o.client_id = c.id
      LEFT JOIN drivers d ON o.driver_id = d.id
      WHERE 1=1
    `;
    const params = [];
    if (all === 'true') {
      // No date filter — return everything
      if (date_from) { params.push(date_from); query += ` AND o.date >= $${params.length}`; }
      if (date_to)   { params.push(date_to);   query += ` AND o.date <= $${params.length}`; }
    } else if (days) {
      query += ` AND o.date >= (NOW() AT TIME ZONE 'America/Toronto')::date - INTERVAL '${parseInt(days)} days'`;
    } else if (date) {
      params.push(date); query += ` AND o.date = $${params.length}`;
    } else {
      query += ` AND o.date = (NOW() AT TIME ZONE 'America/Toronto')::date`;
    }
    if (driver_id) { params.push(driver_id); query += ` AND o.driver_id = $${params.length}`; }
    if (client_id) { params.push(client_id); query += ` AND o.client_id = $${params.length}`; }
    query += ' ORDER BY o.date DESC, o.created_at DESC';
    const { rows } = await pool.query(query, params);
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get single order
router.get('/orders/:id', async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT o.*, 
             c.name as client_name, c.address as client_address,
             c.email as client_email, c.phone as client_phone,
             d.name as driver_name, d.initials as driver_initials, d.color as driver_color
      FROM orders o
      LEFT JOIN clients c ON o.client_id = c.id
      LEFT JOIN drivers d ON o.driver_id = d.id
      WHERE o.id = $1
    `, [req.params.id]);
    if (rows.length === 0) return res.status(404).json({ error: 'Order not found' });
    res.json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Update order status
router.patch('/orders/:id/status', async (req, res) => {
  try {
    const { status, picked_up_at, on_way_at, delivered_at, recipient_name, photo_url, signature_url, notes } = req.body;
    const str20 = (val) => val ? String(val).substring(0, 20) : null;
    const { rows } = await pool.query(`
      UPDATE orders SET
        status = COALESCE($1, status),
        picked_up_at = COALESCE($2, picked_up_at),
        on_way_at = COALESCE($3, on_way_at),
        delivered_at = COALESCE($4, delivered_at),
        recipient_name = COALESCE($5, recipient_name),
        photo_url = COALESCE($6, photo_url),
        signature_url = COALESCE($7, signature_url),
        notes = COALESCE($8, notes),
        updated_at = NOW()
      WHERE id = $9
      RETURNING *
    `, [status, str20(picked_up_at), str20(on_way_at), str20(delivered_at), recipient_name, photo_url, signature_url, notes || null, req.params.id]);
    if (rows.length === 0) return res.status(404).json({ error: 'Order not found' });
    res.json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Assign driver to order
router.patch('/orders/:id/assign', async (req, res) => {
  try {
    const { driver_id } = req.body;
        await pool.query(`
      UPDATE orders SET driver_id = $1, updated_at = NOW()
      WHERE id = $2
    `, [driver_id, req.params.id]);
    const { rows } = await pool.query(`
      SELECT o.*, d.name as driver_name, d.initials as driver_initials, d.color as driver_color
      FROM orders o
      LEFT JOIN drivers d ON o.driver_id = d.id
      WHERE o.id = $1
    `, [req.params.id]);
    if (rows.length === 0) return res.status(404).json({ error: 'Order not found' });
    // Notify driver of new assignment
try {
  const { sendNotification } = await import('./pushNotifications.js');
  await sendNotification('driver', driver_id, '📦 New order assigned', rows[0].address || 'New delivery', { url: '/driver/local' });
} catch(e) {}
    res.json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Create order
router.post('/orders', async (req, res) => {
  try {
    const { address, boxes, amount, date, notes, billing_name, billing_email, billing_phone } = req.body;
    const client_id = req.body.client_id || null;
    const pickup_location = req.body.pickup_location || null;
    const id = req.body.id || `DEL-${new Date().getFullYear()}-MANUAL-${Date.now()}`;
    const driver_id = req.body.driver_id || null;
    const { rows } = await pool.query(`
      INSERT INTO orders (id, client_id, driver_id, address, boxes, amount, date, notes, billing_name, billing_email, billing_phone, pickup_location)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
      ON CONFLICT (id) DO NOTHING
      RETURNING *
    `, [id, client_id, driver_id, address, boxes, amount, date || new Date().toLocaleDateString('en-CA', { timeZone: 'America/Toronto' }), notes, billing_name, billing_email, billing_phone, pickup_location]);
    res.json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── WOOCOMMERCE WEBHOOK ──────────────────────────────────

// A WooCommerce checkout that was started but never completed leaves a blank
// "pending" placeholder. Skip an order ONLY when it has nothing at all on it:
// no items, $0, no email, no name, no address, no delivery details.
// (Google Sheets orders use their own webhook and never go through this check.)
function isEmptyWooOrder(order) {
  const has = v => String(v ?? '').trim() !== '';
  const b = order.billing || {}, sh = order.shipping || {};
  const noItems   = !Array.isArray(order.line_items) || order.line_items.length === 0;
  const noTotal   = !(parseFloat(order.total) > 0);
  const noContact = !has(b.email) && !has(b.first_name) && !has(b.last_name) && !has(b.company) && !has(b.phone);
  const noAddress = !has(b.address_1) && !has(sh.address_1);
  const noDetails = !(order.meta_data || []).some(m => m && !String(m.key || '').startsWith('_') && has(m.value));
  return noItems && noTotal && noContact && noAddress && noDetails;
}

// ── FAILED ORDER ATTEMPTS ───────────────────────────────
router.get('/order-attempts', async (req, res) => {
  try {
    res.json(await getAttemptGroups(parseInt(req.query.hours) || 72, req.query.all === 'true'));
  } catch (err) { res.status(500).json({ error: err.message }); }
});
router.post('/order-attempts/handled', async (req, res) => {
  try { res.json({ success: true, updated: await markHandled(req.body.ip || null) }); }
  catch (err) { res.status(500).json({ error: err.message }); }
});
// One-time catch-up from the website: learn who orders from which address and
// record recent blank attempts (no alerts are sent for past attempts).
router.post('/order-attempts/backfill', async (req, res) => {
  try {
    const auth = Buffer.from('ck_dbc25f00ebbcd23ae64695dbc38145ad50fd65a9:cs_ee1eaa98cacd62619dd0e67f2c719a848ae864c6').toString('base64');
    let real = 0, blank = 0, pages = Math.min(parseInt(req.body?.pages) || 5, 10);
    for (let page = 1; page <= pages; page++) {
      const r = await fetch(`https://transporteurnationalmc.com/wp-json/wc/v3/orders?per_page=100&page=${page}&status=any&orderby=date&order=desc`,
        { headers: { Authorization: `Basic ${auth}` } });
      const list = await r.json();
      if (!Array.isArray(list) || !list.length) break;
      for (const o of list) {
        if (isEmptyWooOrder(o)) { await recordBlankAttempt(o, { alert: false }); blank++; }
        else { await rememberCustomerIp(o); real++; }
      }
      if (list.length < 100) break;
    }
    res.json({ success: true, realOrdersScanned: real, blankAttemptsFound: blank });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/webhook/woocommerce', async (req, res) => {
  // Respond immediately so WooCommerce doesn't time out waiting for us
  res.json({ received: true });

  try {
    const order = req.body;
    console.log('WooCommerce webhook received:', JSON.stringify(order).substring(0, 500));
    if (isEmptyWooOrder(order)) {
      console.log(`⏭️  Skipped empty WooCommerce order #${order.id} (status: ${order.status}, no items, $0, no customer)`);
      try { await recordBlankAttempt(order); } catch (e) { console.error('Record attempt error:', e.message); }
      return;
    }
    try { await rememberCustomerIp(order); } catch (e) { console.error('Remember IP error:', e.message); }

    const wcOrderId = order.id || order.number || Date.now();
    const orderId = `DEL-${new Date().getFullYear()}-${String(wcOrderId).padStart(4, '0')}`;

    // Extract custom fields from meta_data
    const meta = {};
    if (order.meta_data && Array.isArray(order.meta_data)) {
      order.meta_data.forEach(m => { meta[m.key] = m.value; });
    }

    // Also check line items meta
    const lineItemMeta = {};
    if (order.line_items && order.line_items.length > 0) {
      order.line_items.forEach(item => {
        if (item.meta_data) item.meta_data.forEach(m => { lineItemMeta[m.key] = m.value; });
      });
    }

    const billing = order.billing || {};
    const shipping = order.shipping || {};

    // Delivery address — use To_dropoff_location if available, fallback to shipping/billing
    const dropoffLocation = meta['To_dropoff_location'] || lineItemMeta['To_dropoff_location'];
    const shippingAddr = [shipping.address_1, shipping.address_2, shipping.city, shipping.state, shipping.postcode].filter(Boolean).join(', ');
    const billingAddr = [billing.address_1, billing.address_2, billing.city, billing.state, billing.postcode].filter(Boolean).join(', ');
    const address = dropoffLocation || shippingAddr || billingAddr || 'Address pending';

    // Pickup location
    const pickupLocation = meta['From_pickup_location'] || lineItemMeta['From_pickup_location'] || '';

    // People
    const fromAssociateName = meta['From_associate_name'] || lineItemMeta['From_associate_name'] || '';
    const fromAssociatePhone = meta['From_associate_phone'] || lineItemMeta['From_associate_phone'] || '';
    const toAssociateName = meta['To_associate_name'] || lineItemMeta['To_associate_name'] || '';
    const toBusinessName = meta['To_business_name'] || lineItemMeta['To_business_name'] || '';
    const toBusinessPhone = meta['To_business_phone'] || lineItemMeta['To_business_phone'] || '';
    const toDeliveredTime = meta['To_delivered_time'] || lineItemMeta['To_delivered_time'] || '';
    const toDropoffDate = meta['To_dropoff_date'] || lineItemMeta['To_dropoff_date'] || '';
    const fromPickupDate = meta['From_pickup_date'] || lineItemMeta['From_pickup_date'] || '';

    // Order details
    const storeNumber = meta['Store_number'] || lineItemMeta['Store_number'] || '';
    const poNumber = meta['Po_number'] || lineItemMeta['Po_number'] || '';
    const typeBoite = meta['Type_boite'] || lineItemMeta['Type_boite'] || '';
    const villePrix = meta['Ville_prix'] || lineItemMeta['Ville_prix'] || '';
    const deliveryNotes = meta['Delivery_order_notes'] || lineItemMeta['Delivery_order_notes'] || order.customer_note || '';
    const quantite = parseInt(meta['Quantite'] || lineItemMeta['Quantite'] || '1');

    // Get delivery fee from order subtotal (pre-tax, before TPS/TVQ)
// Pre-tax amount = total minus taxes
const amount = parseFloat(order.total || 0) - parseFloat(order.total_tax || 0);
    const boxes = quantite || order.line_items?.reduce((sum, item) => sum + (item.quantity || 1), 0) || 1;

    // Billing info
    const billingName = `${billing.first_name || ''} ${billing.last_name || ''}`.trim() || billing.company || '';
    const billingEmail = meta['Email'] || billing.email || '';
    const billingPhone = fromAssociatePhone || billing.phone || '';

    // Build notes string with all relevant info
    const notesArray = [
      deliveryNotes && `Notes: ${deliveryNotes}`,
      storeNumber && `Store: ${storeNumber}`,
      poNumber && `PO#: ${poNumber}`,
      typeBoite && `Box type: ${typeBoite}`,
      toDeliveredTime && `Requested delivery time: ${toDeliveredTime}`,
      fromAssociateName && `From: ${fromAssociateName}${fromAssociatePhone ? ` (${fromAssociatePhone})` : ''}`,
      pickupLocation && `Pickup: ${pickupLocation}`,
      fromPickupDate && `Pickup date: ${fromPickupDate}`,
      toDropoffDate && `Dropoff date: ${toDropoffDate}`,
    ].filter(Boolean);
    const notes = notesArray.join(' | ');

    // Try to match client by store number or email
    let clientId = null;

    // Email to client mapping — always takes priority
    const EMAIL_CLIENT_MAP = {
      's299pc@staples.com':           'beg_ops',
      'sebastien.gilbert@staples.ca': 'client_6229',
      'cindy.choquette@staples.ca':   'client_6199',
      'patricia.ramos@staples.ca':    'staples_canada_patricia',
      'ashraf.alsarraf@staples.ca':        'client_6234',
      'marie-france.tanguay@staples.ca':   'staples_marie_france',
      'tanya@jonarts.com':                 'jonarts_ops',
      'orders@jonarts.ca':                 'jonarts_ops',
      'accounting@jonarts.com':            'jonarts_finance',
      'aebath@gmail.com':                  'aebath',
    };
   if (billingEmail && EMAIL_CLIENT_MAP[billingEmail.toLowerCase()]) {
  const mappedId = EMAIL_CLIENT_MAP[billingEmail.toLowerCase()];
  // Verify the client exists before assigning
  const { rows: clientCheck } = await pool.query('SELECT id FROM clients WHERE id = $1', [mappedId]);
  if (clientCheck.length > 0) {
    clientId = mappedId;
  }
}

    if (!clientId && order.store_number) {
      const { rows } = await pool.query("SELECT id FROM clients WHERE name ILIKE $1", [`%${storeNumber}%`]);
      if (rows.length > 0) clientId = rows[0].id;
    }
    if (!clientId && billingEmail) {
      const { rows } = await pool.query('SELECT id FROM clients WHERE LOWER(email) = LOWER($1)', [billingEmail]);
      if (rows.length > 0) clientId = rows[0].id;
    }

    // Create new client if no match
    if (!clientId) {
      const clientName = toBusinessName || billing.company || billingName || billingEmail || 'New Client';
      const newClientId = `client_${wcOrderId}`;
      await pool.query(`
        INSERT INTO clients (id, name, address, email, language, signoff)
        VALUES ($1, $2, $3, $4, 'fr', 'MERCI DE VOTRE CONFIANCE!')
        ON CONFLICT (id) DO NOTHING
      `, [newClientId, clientName, address, billingEmail]);
      clientId = newClientId;
    }

    await pool.query(`
      INSERT INTO orders (id, client_id, address, boxes, amount, status, date, notes,
        billing_name, billing_email, billing_phone, pickup_location,
        from_associate_name,
        to_associate_name, to_business_name, to_business_phone,
        po_number, requested_delivery_time, store_number, type_boite,
        to_dropoff_date, from_pickup_date)
      VALUES ($1,$2,$3,$4,$5,'waiting',(NOW() AT TIME ZONE 'America/Toronto')::date,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
      ON CONFLICT (id) DO NOTHING
    `, [orderId, clientId, address, boxes, amount, notes,
        billingName, billingEmail, billingPhone, pickupLocation,
        fromAssociateName,
        toAssociateName, toBusinessName, toBusinessPhone,
        poNumber, toDeliveredTime, storeNumber, typeBoite,
        toDropoffDate, fromPickupDate]);

    console.log(`✅ Order: ${orderId} | To: ${toAssociateName} at ${address} | Store: ${storeNumber} | PO: ${poNumber}`);
    // Notify admins of new order
    try {
      const { notifyAdmins } = await import('./pushNotifications.js');
      await notifyAdmins('📦 New order received', `${orderId} · ${address}`, { url: '/admin' });
    } catch(e) {}
  } catch (err) {
    console.error('❌ Webhook error:', err);
  }
});

// ── DRIVERS ──────────────────────────────────────────────

router.get('/drivers', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM drivers WHERE active = true ORDER BY name');
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/drivers', async (req, res) => {
  try {
    const { id, name, role, initials, color, pin } = req.body;
    const { rows } = await pool.query(`
      INSERT INTO drivers (id, name, role, initials, color, pin)
      VALUES ($1, $2, $3, $4, $5, $6)
      RETURNING *
    `, [id, name, role, initials, color, pin]);
    res.json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.patch('/drivers/:id', async (req, res) => {
  try {
    const { name, pin, role, color, initials, active } = req.body;
    const { rows } = await pool.query(`
      UPDATE drivers SET
        name     = COALESCE($1, name),
        pin      = COALESCE($2, pin),
        role     = COALESCE($3, role),
        color    = COALESCE($4, color),
        initials = COALESCE($5, initials),
        active   = COALESCE($6, active)
      WHERE id = $7 RETURNING *
    `, [name, pin, role, color, initials, active, req.params.id]);
    res.json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Verify PIN
router.post('/auth/verify-pin', async (req, res) => {
  try {
    const { type, id, pin } = req.body;
    if (type === 'admin') {
      const { rows } = await pool.query('SELECT * FROM admin_users WHERE pin = $1 AND active = true LIMIT 1', [pin]);
      return res.json({ success: rows.length > 0 });
    }
    if (type === 'driver') {
  // If id provided, verify by id + pin. Otherwise find by pin alone.
  let query, params;
  if (id) {
    query = 'SELECT * FROM drivers WHERE id = $1 AND pin = $2 AND active = true';
    params = [id, pin];
  } else {
    query = 'SELECT * FROM drivers WHERE pin = $1 AND active = true LIMIT 1';
    params = [pin];
  }
  const { rows } = await pool.query(query, params);
  return res.json({ success: rows.length > 0, driver: rows[0] });
}
    res.status(400).json({ error: 'Invalid type' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── CLIENTS ──────────────────────────────────────────────

router.get('/clients', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT id, name, address, email, language, signoff, active, client_group, role FROM clients ORDER BY name');
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/clients', async (req, res) => {
  try {
    const { id, name, address, email, password, language, signoff } = req.body;
    const { rows } = await pool.query(`
      INSERT INTO clients (id, name, address, email, password, language, signoff)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
      RETURNING id, name, address, email, language, signoff, active
    `, [id || name.toLowerCase().replace(/\s+/g, '_'), name, address, email, password, language || 'fr', signoff]);
    res.json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});



// ── INVOICES ──────────────────────────────────────────────

router.get('/invoices', async (req, res) => {
  try {
    const { client_id } = req.query;
    let query = `
      SELECT i.*, c.name as client_name
      FROM invoices i
      LEFT JOIN clients c ON i.client_id = c.id
      WHERE 1=1
    `;
    const params = [];
    if (client_id) { params.push(client_id); query += ` AND i.client_id = $${params.length}`; }
    query += ' ORDER BY i.created_at DESC';
    const { rows } = await pool.query(query, params);
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/invoices', async (req, res) => {
  try {
    const { id, type, client_id, route, date_from, date_to, days, subtotal, tps, tvq, total, po_number } = req.body;
    let query, params;
    if (id) {
      query = `INSERT INTO invoices (id, type, client_id, route, date_from, date_to, days, subtotal, tps, tvq, total, po_number)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING *`;
      params = [id, type, client_id || null, route, date_from, date_to, days, subtotal, tps, tvq, total, po_number || null];
    } else {
      query = `INSERT INTO invoices (type, client_id, route, date_from, date_to, days, subtotal, tps, tvq, total, po_number)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`;
      params = [type, client_id || null, route, date_from, date_to, days, subtotal, tps, tvq, total, po_number || null];
    }
    const { rows } = await pool.query(query, params);
    res.json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.patch('/invoices/:id/pay', async (req, res) => {
  try {
    const { eft_number } = req.body;
    const { rows } = await pool.query(`
      UPDATE invoices SET status = 'paid', eft_number = $1, paid_at = NOW()
      WHERE id = $2 RETURNING *
    `, [eft_number, req.params.id]);
    res.json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.patch('/invoices/:id/bill-to', async (req, res) => {
  try {
    const { bill_to_name, bill_to_address } = req.body;
    await pool.query(
      'UPDATE invoices SET bill_to_name = $1, bill_to_address = $2 WHERE id = $3',
      [bill_to_name || null, bill_to_address || null, req.params.id]
    );
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── STATS ────────────────────────────────────────────────

router.get('/stats/today', async (req, res) => {
  try {
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Toronto' });
    const { rows: orderStats } = await pool.query(`
      SELECT
        COUNT(*) as total,
        COUNT(*) FILTER (WHERE status = 'delivered') as delivered,
        COUNT(*) FILTER (WHERE status IN ('picked','enroute')) as active
      FROM orders WHERE date = $1
    `, [today]);
    const { rows: invoiceStats } = await pool.query(`
      SELECT
        COUNT(*) FILTER (WHERE status = 'pending') as pending,
        SUM(total) FILTER (WHERE status = 'pending') as pending_amount,
        COUNT(*) FILTER (WHERE status = 'overdue') as overdue
      FROM invoices
    `);
    res.json({ orders: orderStats[0], invoices: invoiceStats[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── GPS LOCATION ─────────────────────────────────────────

router.post('/drivers/:id/location', async (req, res) => {
  // Only save location if driver is on duty
const { rows: dutyCheck } = await pool.query('SELECT on_duty FROM drivers WHERE id = $1', [req.params.id]);
if (!dutyCheck[0]?.on_duty) return res.json({ success: false, reason: 'off_duty' });
  try {
    const { lat, lng } = req.body;
    await pool.query(`ALTER TABLE drivers ADD COLUMN IF NOT EXISTS last_lat FLOAT`);
    await pool.query(`ALTER TABLE drivers ADD COLUMN IF NOT EXISTS last_lng FLOAT`);
    await pool.query(`ALTER TABLE drivers ADD COLUMN IF NOT EXISTS location_updated_at TIMESTAMP`);
    await pool.query(
      `UPDATE drivers SET last_lat = $1, last_lng = $2, location_updated_at = NOW() WHERE id = $3`,
      [lat, lng, req.params.id]
    );
    res.json({ success: true });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

router.get('/drivers/:id/location', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT last_lat as lat, last_lng as lng, location_updated_at FROM drivers WHERE id = $1`,
      [req.params.id]
    );
    if (rows.length === 0 || !rows[0].lat) return res.json({ lat: null, lng: null });
    res.json(rows[0]);
  } catch(err) { res.status(500).json({ error: err.message }); }
});

// Get all portal clients (for settings page)
router.get('/clients/portal', async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT id, name, email, password, role, client_group, active
      FROM clients 
      WHERE active = true 
      AND role IS NOT NULL
      AND email IS NOT NULL
      ORDER BY client_group, role DESC
    `);
    res.json(rows);
  } catch(err) { res.status(500).json({ error: err.message }); }
});

// Disable/update a client
router.patch('/clients/:id', async (req, res) => {
  try {
    const { active, password, name, role } = req.body;
    const { rows } = await pool.query(`
      UPDATE clients SET
        active   = COALESCE($1, active),
        password = COALESCE($2, password),
        name     = COALESCE($3, name),
        role     = COALESCE($4, role)
      WHERE id = $5 RETURNING id, name, email, role, client_group, active
    `, [active, password, name, role, req.params.id]);
    res.json(rows[0]);
  } catch(err) { res.status(500).json({ error: err.message }); }
});

// Change admin PIN
router.post('/admin/change-pin', async (req, res) => {
  try {
    const { currentPin, newPin } = req.body;
    const { rows } = await pool.query(
      'SELECT * FROM admin_users WHERE pin = $1 AND active = true LIMIT 1',
      [currentPin]
    );
    if (rows.length === 0) return res.status(401).json({ error: 'Current PIN is incorrect' });
    await pool.query('UPDATE admin_users SET pin = $1 WHERE active = true', [newPin]);
    res.json({ success: true });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

// Update invoice type
router.patch('/invoices/:id/type', async (req, res) => {
  try {
    const { type } = req.body;
    const { rows } = await pool.query(
      `UPDATE invoices SET type = $1 WHERE id = $2 RETURNING *`,
      [type, req.params.id]
    );
    res.json(rows[0]);
  } catch(err) { res.status(500).json({ error: err.message }); }
});

// Stats for payments page
router.get('/stats/payments', async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT
        COALESCE(SUM(total) FILTER (WHERE status = 'paid'), 0) as collected_ytd,
        COALESCE(SUM(total) FILTER (WHERE status = 'pending'), 0) as pending,
        COALESCE(SUM(total) FILTER (WHERE status = 'overdue'), 0) as overdue
      FROM invoices
      WHERE EXTRACT(YEAR FROM created_at) = EXTRACT(YEAR FROM NOW())
    `);
    res.json(rows[0]);
  } catch(err) { res.status(500).json({ error: err.message }); }
});

// Preview reminder email
router.post('/invoices/reminder-preview', async (req, res) => {
  try {
    const { invoiceId } = req.body;

    const { rows } = await pool.query(`
      SELECT i.*, c.name as client_name, c.email as client_email, c.client_group
      FROM invoices i
      LEFT JOIN clients c ON i.client_id = c.id
      WHERE i.id = $1
    `, [invoiceId]);

    if (rows.length === 0) return res.status(404).json({ error: 'Invoice not found' });
    const inv = rows[0];

    const { rows: contacts } = await pool.query(`
      SELECT email FROM clients 
      WHERE client_group = (SELECT client_group FROM clients WHERE id = $1 LIMIT 1)
      AND role = 'finance' AND active = true
    `, [inv.client_id]);

    if (contacts.length === 0) return res.status(400).json({ error: 'No finance contact found for this client' });

const toEmails = contacts.map(c => c.email).join(', ');
    const total    = `$${parseFloat(inv.total || 0).toLocaleString('en-CA', { minimumFractionDigits: 2 })}`;
    const dateFrom = inv.date_from ? new Date(inv.date_from).toISOString().split('T')[0] : '';
    const dateTo   = inv.date_to   ? new Date(inv.date_to).toISOString().split('T')[0]   : '';

    res.json({
      success: true,
      to: toEmails,
      subject: `Rappel de paiement / Payment Reminder — Invoice #${invoiceId}`,
      dateFrom,
      dateTo,
      total,
      hasPdf: !!inv.pdf_url,
      clientName: inv.client_name,
    });
  } catch(err) {
    res.status(500).json({ error: err.message });
  }
});

// Send payment reminder email
router.post('/invoices/send-reminder', async (req, res) => {
  try {
    const { invoiceId, to, subject, note } = req.body;

    const { rows } = await pool.query(`
      SELECT i.*, c.name as client_name, c.email as client_email
      FROM invoices i
      LEFT JOIN clients c ON i.client_id = c.id
      WHERE i.id = $1
    `, [invoiceId]);

    if (rows.length === 0) return res.status(404).json({ error: 'Invoice not found' });
    const inv = rows[0];

    // Use provided 'to' or fall back to finance contacts
    let toEmails = to;
    if (!toEmails) {
      const { rows: contacts } = await pool.query(`
        SELECT email FROM clients 
        WHERE client_group = (SELECT client_group FROM clients WHERE id = $1 LIMIT 1)
        AND role = 'finance' AND active = true
      `, [inv.client_id]);
      if (contacts.length === 0) return res.status(400).json({ error: 'No finance contact found' });
      toEmails = contacts.map(c => c.email).join(', ');
    }

    const emailSubject = subject || `Rappel de paiement / Payment Reminder — Invoice #${invoiceId}`;
    const total    = `$${parseFloat(inv.total || 0).toLocaleString('en-CA', { minimumFractionDigits: 2 })}`;
    const dateFrom = inv.date_from ? new Date(inv.date_from).toISOString().split('T')[0] : '';
    const dateTo   = inv.date_to   ? new Date(inv.date_to).toISOString().split('T')[0]   : '';

    const noteHtml = note ? `
      <div style="background:#FEF3C7;border-radius:8px;padding:12px;margin-bottom:16px;border:1px solid #D97706">
        <p style="margin:0;color:#92400E;font-size:13px">${note}</p>
      </div>` : '';

    const html = `
      <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto">
        <div style="background:#1A1208;padding:20px;text-align:center;border-radius:12px 12px 0 0">
          <h1 style="color:#FAF7F0;margin:0;font-size:20px">🦅 Transporteur National MC INC.</h1>
        </div>
        <div style="padding:30px;background:#FAF7F0">
          ${noteHtml}
          <p style="color:#1A1208">Bonjour / Hello,</p>
          <p style="color:#1A1208">Ceci est un rappel amical concernant la facture suivante qui est toujours en attente de paiement.</p>
          <p style="color:#1A1208">This is a friendly reminder regarding the following invoice which is still pending payment.</p>
          
          <div style="background:white;border-radius:12px;padding:20px;margin:20px 0;border:1px solid #e0d9cc">
            <table style="width:100%;border-collapse:collapse">
              <tr><td style="color:#8B6914;font-size:12px;padding:4px 0">Invoice #</td><td style="font-weight:bold;padding:4px 0">#${inv.id}</td></tr>
              <tr><td style="color:#8B6914;font-size:12px;padding:4px 0">Period</td><td style="padding:4px 0">${dateFrom} – ${dateTo}</td></tr>
              <tr><td style="color:#8B6914;font-size:12px;padding:4px 0">Type</td><td style="padding:4px 0">${inv.type === 'contract' ? `Contract · ${inv.route} route` : 'Local deliveries'}</td></tr>
              <tr style="border-top:1px solid #e0d9cc">
                <td style="color:#8B6914;font-size:12px;padding:8px 0 4px;font-weight:bold">TOTAL DUE</td>
                <td style="padding:8px 0 4px;font-weight:bold;font-size:18px;color:#C0392B">${total}</td>
              </tr>
            </table>
          </div>

          ${inv.pdf_url ? `<p style="color:#1A1208">📄 <a href="${inv.pdf_url}" style="color:#C0392B">Click here to view/download your invoice PDF</a></p>` : ''}

          <p style="color:#1A1208">Pour effectuer votre paiement par virement électronique / To make payment by EFT:</p>
          <div style="background:white;border-radius:8px;padding:12px;margin:10px 0;border:1px solid #e0d9cc">
            <p style="margin:0;color:#1A1208"><strong>Transporteur National MC INC.</strong></p>
            <p style="margin:4px 0;color:#8B6914;font-size:13px">TPS: 716580816RT0001 | TVQ: 1231116555TQ0001</p>
          </div>

          <p style="color:#1A1208">Si vous avez des questions, n'hésitez pas à nous contacter. / If you have any questions, please don't hesitate to contact us.</p>
          <p style="color:#1A1208">Merci / Thank you,<br><strong>Transporteur National MC INC.</strong><br>
          📧 transporteurnationalmc@gmail.com</p>
        </div>
        <div style="background:#1A1208;padding:12px;text-align:center;border-radius:0 0 12px 12px">
          <p style="color:rgba(250,247,240,0.4);font-size:11px;margin:0">MERCI DE VOTRE CONFIANCE!</p>
        </div>
      </div>
    `;

    const resendRes = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${process.env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: 'Transporteur National MC <onboarding@resend.dev>',
        to: toEmails.split(',').map(e => e.trim()),
        subject: emailSubject,
        html,
      }),
    });

    const resendData = await resendRes.json();
    if (!resendRes.ok) throw new Error(resendData?.message || JSON.stringify(resendData));

    console.log(`📧 Reminder sent for invoice #${invoiceId} to ${toEmails}`);
    res.json({ success: true, sentTo: toEmails });
  } catch(err) {
    console.error('Send reminder error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Upload delivery photo or signature
router.post('/upload/delivery-photo', async (req, res) => {
  try {
    const { imageBase64, orderId } = req.body;
    const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
    const apiKey    = process.env.CLOUDINARY_API_KEY;
    const apiSecret = process.env.CLOUDINARY_API_SECRET;

    const timestamp = Math.round(Date.now() / 1000);
    const publicId  = `deliveries/${orderId}_${timestamp}`;
    const { createHash } = await import('crypto');
    const signature = createHash('sha1').update(`public_id=${publicId}&timestamp=${timestamp}${apiSecret}`).digest('hex');

    const boundary = '----FormBoundary' + Math.random().toString(36).slice(2);
    const fields = {
      file: `data:image/jpeg;base64,${imageBase64}`,
      public_id: publicId,
      timestamp: String(timestamp),
      api_key: apiKey,
      signature,
    };

    let body = '';
    for (const [key, value] of Object.entries(fields)) {
      body += `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`;
    }
    body += `--${boundary}--\r\n`;

    const uploadRes = await fetch(
      `https://api.cloudinary.com/v1_1/${cloudName}/image/upload`,
      { method: 'POST', headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` }, body }
    );
    const uploadData = await uploadRes.json();
    if (!uploadRes.ok || uploadData.error) throw new Error(uploadData.error?.message || 'Upload failed');

    res.json({ success: true, url: uploadData.secure_url });
  } catch(err) {
    console.error('Photo upload error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Manual trigger for auto-invoice (for testing)
router.post('/invoices/generate-local', async (req, res) => {
  try {
    const { dateFrom, dateTo, clientGroup } = req.body;
    const { generateLocalInvoices, getInvoicePeriods } = await import('./autoInvoice.js');
    let from = dateFrom, to = dateTo;
    if (!from || !to) {
      const today = new Date();
      const { period1, period2 } = getInvoicePeriods(today);
      const period = today.getDate() <= 15 ? period1 : period2;
      from = period.from; to = period.to;
    }
    const results = await generateLocalInvoices(from, to, clientGroup);
    res.json(results);
  } catch(err) { res.status(500).json({ error: err.message }); }
});
router.post('/invoices/generate-uap', async (req, res) => {
  try {
    const { dateFrom, dateTo, storeId, hours } = req.body;
    const { generateUAPInvoice } = await import('./autoInvoice.js');
    const result = await generateUAPInvoice(dateFrom, dateTo, storeId || 'uap', hours ?? null);
    res.json(result);
  } catch(err) { res.status(500).json({ error: err.message }); }
});

// Add Elaine to BEG
router.post('/setup/add-elaine', async (req, res) => {
  try {
    await pool.query(`
      INSERT INTO clients (id, name, email, password, role, client_group, language, signoff, active)
      VALUES ('beg_finance3', 'Bureau en Gros #299', 'Elaine.Olivier@staples.ca', 'staples2026', 'finance', 'beg', 'fr', 'MERCI DE VOTRE CONFIANCE!', true)
      ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email, active = true
    `);
    res.json({ success: true });
} catch(err) { res.status(500).json({ error: err.message }); }
});

// Invoice preview — handles both local and contract
router.get('/invoices/:id/preview', async (req, res) => {
  try {
    const { rows: invRows } = await pool.query(
      `SELECT i.*, COALESCE(c.client_group, i.client_id) as client_group, c.name as client_name FROM invoices i LEFT JOIN clients c ON i.client_id = c.id WHERE i.id = $1`,
      [req.params.id]
    );
    if (invRows.length === 0) return res.status(404).send('Invoice not found');
    const inv = invRows[0];

    let orders = [];
    if (inv.type === 'local') {
      // Check for explicit invoice_orders first
      await pool.query(`CREATE TABLE IF NOT EXISTS invoice_orders (invoice_id INTEGER, order_id VARCHAR(100), PRIMARY KEY (invoice_id, order_id))`);
      const { rows: linked } = await pool.query(
        `SELECT order_id FROM invoice_orders WHERE invoice_id = $1`, [req.params.id]
      );
      if (linked.length > 0) {
        const ids = linked.map(r => r.order_id);
        const { rows } = await pool.query(
          `SELECT o.* FROM orders o WHERE o.id = ANY($1) ORDER BY o.date ASC`, [ids]
        );
        orders = rows;
      } else {
        const { rows } = await pool.query(`
          SELECT o.* FROM orders o
          LEFT JOIN clients c ON o.client_id = c.id
          WHERE c.client_group = $1 AND o.status = 'delivered'
            AND o.date >= $2 AND o.date <= $3
          ORDER BY o.date ASC
        `, [inv.client_group, inv.date_from, inv.date_to]);
        orders = rows;
      }
    }

        const { generateInvoiceHTML } = await import('./generateInvoicePDF.js');
    // Fetch extras for contract invoices
       let extras = [];
    try {
      const extrasResult = await pool.query(
        `SELECT * FROM invoice_extras WHERE invoice_id = $1 ORDER BY created_at ASC`,
        [req.params.id]
      );
      extras = extrasResult.rows || [];
    } catch(e) { extras = []; }
    const html = generateInvoiceHTML(inv, orders, inv.client_group || inv.client_id, extras, inv.po_number || null);
    res.setHeader('Content-Type', 'text/html');
    res.send(html);
  } catch(err) {
    res.status(500).send('Error: ' + err.message);
  }
});
// Generate real PDF via PDFShift
router.post('/invoices/:id/generate-pdf', async (req, res) => {
  try {
    const { rows: invRows } = await pool.query(
      `SELECT i.*, COALESCE(c.client_group, i.client_id) as client_group, c.name as client_name FROM invoices i LEFT JOIN clients c ON i.client_id = c.id WHERE i.id = $1`,
      [req.params.id]
    );
    if (invRows.length === 0) return res.status(404).json({ error: 'Invoice not found' });
    const inv = invRows[0];
    let orders = [];
    if (inv.type === 'local') {
      await pool.query(`CREATE TABLE IF NOT EXISTS invoice_orders (invoice_id INTEGER, order_id VARCHAR(100), PRIMARY KEY (invoice_id, order_id))`);
      const { rows: linked } = await pool.query(
        `SELECT order_id FROM invoice_orders WHERE invoice_id = $1`, [req.params.id]
      );
      if (linked.length > 0) {
        const ids = linked.map(r => r.order_id);
        const { rows } = await pool.query(
          `SELECT o.* FROM orders o WHERE o.id = ANY($1) ORDER BY o.date ASC`, [ids]
        );
        orders = rows;
      } else {
        const { rows } = await pool.query(`
          SELECT o.* FROM orders o
          LEFT JOIN clients c ON o.client_id = c.id
          WHERE c.client_group = $1 AND o.status = 'delivered'
            AND o.date >= $2 AND o.date <= $3
          ORDER BY o.date ASC
        `, [inv.client_group, inv.date_from, inv.date_to]);
        orders = rows;
      }
    }
        const { generateInvoiceHTML } = await import('./generateInvoicePDF.js');
    let extras = [];
    try {
      const extrasResult = await pool.query(
        `SELECT * FROM invoice_extras WHERE invoice_id = $1 ORDER BY created_at ASC`,
        [req.params.id]
      );
      extras = extrasResult.rows || [];
    } catch(e) { extras = []; }
    const html = generateInvoiceHTML(inv, orders, inv.client_group || inv.client_id, extras, inv.po_number || null);
    const pdfRes = await fetch('https://api.pdfshift.io/v3/convert/pdf', {
      method: 'POST',
      headers: {
        'Authorization': `Basic ${Buffer.from(`api:${process.env.PDFSHIFT_API_KEY}`).toString('base64')}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ source: html, landscape: false, use_print: false }),
    });
    
    if (!pdfRes.ok) throw new Error(`PDFShift error: ${await pdfRes.text()}`);
    const pdfBuffer = await pdfRes.arrayBuffer();
    const pdfBase64 = Buffer.from(pdfBuffer).toString('base64');
    const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
    const apiKey    = process.env.CLOUDINARY_API_KEY;
    const apiSecret = process.env.CLOUDINARY_API_SECRET;
    const timestamp = Math.round(Date.now() / 1000);
    const publicId  = `invoices/invoice_${req.params.id}`;
    const { createHash } = await import('crypto');
    const signature = createHash('sha1').update(`public_id=${publicId}&timestamp=${timestamp}${apiSecret}`).digest('hex');
    const boundary = '----FormBoundary' + Math.random().toString(36).slice(2);
    const fields = { file: `data:application/pdf;base64,${pdfBase64}`, public_id: publicId, timestamp: String(timestamp), api_key: apiKey, signature };
    let body = '';
    for (const [key, value] of Object.entries(fields)) {
      body += `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`;
    }
    body += `--${boundary}--\r\n`;
    const uploadRes = await fetch(`https://api.cloudinary.com/v1_1/${cloudName}/raw/upload`,
      { method: 'POST', headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` }, body }
    );
    const uploadData = await uploadRes.json();
    if (!uploadRes.ok || uploadData.error) throw new Error(uploadData.error?.message || 'Upload failed');
    await pool.query(`UPDATE invoices SET pdf_url = $1 WHERE id = $2`, [uploadData.secure_url, req.params.id]);
    res.json({ success: true, pdf_url: uploadData.secure_url });
  } catch(err) {
    console.error('Generate PDF error:', err);
    res.status(500).json({ error: err.message });
  }
});
// Edit order fields
router.patch('/orders/:id/edit', async (req, res) => {
  try {
    const { address, boxes, amount, date, driver_id, status, notes } = req.body;
    // client_id / pickup_location only change when sent; '' clears them
    const hasClient = Object.prototype.hasOwnProperty.call(req.body, 'client_id');
    const hasPickup = Object.prototype.hasOwnProperty.call(req.body, 'pickup_location');
    const { rows } = await pool.query(`
      UPDATE orders SET
        address   = COALESCE($1, address),
        boxes     = COALESCE($2, boxes),
        amount    = COALESCE($3, amount),
        date      = COALESCE($4, date),
        driver_id = $5,
        status    = COALESCE($6, status),
        notes     = COALESCE($7, notes),
        client_id       = CASE WHEN $9  THEN $10 ELSE client_id END,
        pickup_location = CASE WHEN $11 THEN $12 ELSE pickup_location END,
        updated_at = NOW()
      WHERE id = $8 RETURNING *
    `, [address, boxes, amount, date, driver_id || null, status || null, notes || null, req.params.id,
        hasClient, req.body.client_id || null, hasPickup, req.body.pickup_location || null]);
    res.json(rows[0]);
  } catch(err) { res.status(500).json({ error: err.message }); }
});
// Delete order
router.delete('/orders/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM orders WHERE id = $1', [req.params.id]);
    res.json({ success: true });
  } catch(err) { res.status(500).json({ error: err.message }); }
});
// Delete invoice
router.delete('/invoices/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM invoices WHERE id = $1', [req.params.id]);
    res.json({ success: true });
  } catch(err) { res.status(500).json({ error: err.message }); }
});
// Proof of delivery — HTML preview for browser printing
router.get('/orders/:id/proof-pdf', async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT o.*, d.name as driver_name
      FROM orders o
      LEFT JOIN drivers d ON o.driver_id = d.id
      WHERE o.id = $1
    `, [req.params.id]);
    if (rows.length === 0) return res.status(404).send('Order not found');
    const order = rows[0];
    const { generateProofHTML } = await import('./generateProofPDF.js');
    const html = generateProofHTML(order);
    res.setHeader('Content-Type', 'text/html');
    res.send(html);
  } catch(err) {
    res.status(500).send('Error: ' + err.message);
  }
});
// Push notification subscription
router.post('/push/subscribe', async (req, res) => {
  try {
    const { subscription, userType, userId } = req.body;
    const { saveSubscription } = await import('./pushNotifications.js');
    await saveSubscription(subscription, userType, userId);
    res.json({ success: true });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

// Send test notification
router.post('/push/test', async (req, res) => {
  try {
    const { userType, userId } = req.body;
    const { sendNotification } = await import('./pushNotifications.js');
    await sendNotification(userType, userId, '🔔 Test notification', 'Push notifications are working!');
    res.json({ success: true });
  } catch(err) { res.status(500).json({ error: err.message }); }
});
// Manual contract invoice generation
router.post('/invoices/generate-contract', async (req, res) => {
  try {
    const { dateFrom, dateTo, days } = req.body;
    const { generateContractInvoices, getPreviousWeekDates } = await import('./contractInvoice.js');
    let from = dateFrom, to = dateTo;
    if (!from || !to) {
      const prev = getPreviousWeekDates();
      from = prev.from; to = prev.to;
    }
    const results = await generateContractInvoices(from, to, days || 5);
    res.json(results);
  } catch(err) { res.status(500).json({ error: err.message }); }
});
// Send invoice by email to client
router.post('/invoices/:id/send-email', async (req, res) => {
  try {
    const { to, subject, note } = req.body;
    const { rows: invRows } = await pool.query(`
      SELECT i.*, COALESCE(c.client_group, i.client_id) as client_group, c.name as client_name
      FROM invoices i
      LEFT JOIN clients c ON i.client_id = c.id
      WHERE i.id = $1
    `, [req.params.id]);
    if (invRows.length === 0) return res.status(404).json({ error: 'Invoice not found' });
    const inv = invRows[0];
    if (!inv.pdf_url) return res.status(400).json({ error: 'No PDF generated yet. Generate PDF first.' });

    // Get finance contacts for this client
    const { rows: contacts } = await pool.query(`
      SELECT email FROM clients
      WHERE client_group = (SELECT client_group FROM clients WHERE id = $1 LIMIT 1)
      AND role = 'finance' AND active = true
    `, [inv.client_id]);

    if (contacts.length === 0) return res.status(400).json({ error: 'No finance contact found for this client' });
    const toEmails = to ? to.split(',').map(e => e.trim()) : contacts.map(c => c.email);
    const emailSubject = subject || `Facture #${inv.id} — Transporteur National MC INC.`;
    const dateFrom = inv.date_from ? new Date(inv.date_from).toISOString().split('T')[0] : '';
    const dateTo   = inv.date_to   ? new Date(inv.date_to).toISOString().split('T')[0]   : '';
    const total    = `$${parseFloat(inv.total||0).toLocaleString('en-CA', {minimumFractionDigits:2})}`;
    const typeLabel = inv.type === 'contract' ? `Contrat · Route ${inv.route}` : 'Livraisons locales';
    const noteHtml = note ? `<div style="background:#FEF3C7;border-radius:8px;padding:12px;margin-bottom:16px;border:1px solid #D97706"><p style="margin:0;color:#92400E;font-size:13px">${note}</p></div>` : '';

    const html = `
      <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto">
        <div style="background:#1A1208;padding:20px;text-align:center;border-radius:12px 12px 0 0">
          <h1 style="color:#FAF7F0;margin:0;font-size:20px">🦅 Transporteur National MC INC.</h1>
        </div>
        <div style="padding:30px;background:#FAF7F0">
        ${noteHtml}
          <p style="color:#1A1208">Bonjour / Hello,</p>
          <p style="color:#1A1208">Veuillez trouver ci-joint votre facture. / Please find your invoice below.</p>
          <div style="background:white;border-radius:12px;padding:20px;margin:20px 0;border:1px solid #e0d9cc">
            <table style="width:100%;border-collapse:collapse">
              <tr><td style="color:#8B6914;font-size:12px;padding:4px 0">Facture / Invoice #</td><td style="font-weight:bold;padding:4px 0">#${inv.id}</td></tr>
              <tr><td style="color:#8B6914;font-size:12px;padding:4px 0">Type</td><td style="padding:4px 0">${typeLabel}</td></tr>
              <tr><td style="color:#8B6914;font-size:12px;padding:4px 0">Période / Period</td><td style="padding:4px 0">${dateFrom} – ${dateTo}</td></tr>
              <tr style="border-top:1px solid #e0d9cc">
                <td style="color:#8B6914;font-size:12px;padding:8px 0 4px;font-weight:bold">TOTAL</td>
                <td style="padding:8px 0 4px;font-weight:bold;font-size:18px;color:#C0392B">${total}</td>
              </tr>
            </table>
          </div>
          <p style="color:#1A1208">📄 <a href="${inv.pdf_url}" style="color:#C0392B">Télécharger la facture PDF / Download Invoice PDF</a></p>
          <p style="color:#1A1208;margin-top:16px">Pour effectuer votre paiement par virement électronique / To make payment by EFT:</p>
          <div style="background:white;border-radius:8px;padding:12px;margin:10px 0;border:1px solid #e0d9cc">
            <p style="margin:0;color:#1A1208"><strong>Transporteur National MC INC.</strong></p>
            <p style="margin:4px 0;color:#8B6914;font-size:13px">TPS: 716580816RT0001 | TVQ: 1231116555TQ0001</p>
          </div>
          <p style="color:#1A1208">Merci / Thank you,<br><strong>Transporteur National MC INC.</strong><br>📧 transporteurnationalmc@gmail.com</p>
        </div>
        <div style="background:#1A1208;padding:12px;text-align:center;border-radius:0 0 12px 12px">
          <p style="color:rgba(250,247,240,0.4);font-size:11px;margin:0">MERCI DE VOTRE CONFIANCE!</p>
        </div>
      </div>
    `;

    const resendRes = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${process.env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: 'Transporteur National MC <onboarding@resend.dev>',
        to: Array.isArray(toEmails) ? toEmails : [toEmails],
        subject: emailSubject,
        html,
      }),
    });

    const resendData = await resendRes.json();
    if (!resendRes.ok) throw new Error(resendData?.message || JSON.stringify(resendData));

    console.log(`📧 Invoice #${inv.id} sent to ${toEmails.join(', ')}`);
    res.json({ success: true, sentTo: toEmails.join(', ') });
  } catch(err) {
    console.error('Send invoice email error:', err);
    res.status(500).json({ error: err.message });
  }
});
// Email preview for invoice
router.get('/invoices/:id/email-preview', async (req, res) => {
  try {
    const { rows: invRows } = await pool.query(`
      SELECT i.*, COALESCE(c.client_group, i.client_id) as client_group, c.name as client_name
      FROM invoices i LEFT JOIN clients c ON i.client_id = c.id WHERE i.id = $1
    `, [req.params.id]);
    if (invRows.length === 0) return res.status(404).json({ error: 'Invoice not found' });
    const inv = invRows[0];

    const { rows: contacts } = await pool.query(`
      SELECT email FROM clients
      WHERE client_group = (SELECT client_group FROM clients WHERE id = $1 LIMIT 1)
      AND role = 'finance' AND active = true
    `, [inv.client_id]);

    if (contacts.length === 0) return res.status(400).json({ error: 'No finance contact found' });

    const dateFrom = inv.date_from ? new Date(inv.date_from).toISOString().split('T')[0] : '';
    const dateTo   = inv.date_to   ? new Date(inv.date_to).toISOString().split('T')[0]   : '';
    const total    = `$${parseFloat(inv.total||0).toLocaleString('en-CA', {minimumFractionDigits:2})}`;
    const typeLabel = inv.type === 'contract' ? `Contract · Route ${inv.route}` : 'Local deliveries';

    res.json({
      success: true,
      to: contacts.map(c => c.email).join(', '),
      subject: `Facture #${inv.id} — Transporteur National MC INC.`,
      invoiceId: inv.id,
      dateFrom, dateTo, total,
      type: typeLabel,
      hasPdf: !!inv.pdf_url,
    });
  } catch(err) { res.status(500).json({ error: err.message }); }
});
// Dashboard stats
router.get('/stats/dashboard', async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT
        -- Today
        COALESCE(SUM(CASE WHEN DATE(o.date) = (NOW() AT TIME ZONE 'America/Toronto')::date AND o.status = 'delivered' THEN o.amount ELSE 0 END), 0) as today_revenue,
        COUNT(CASE WHEN DATE(o.date) = (NOW() AT TIME ZONE 'America/Toronto')::date THEN 1 END) as today_orders,
        -- This week
        COALESCE(SUM(CASE WHEN o.date >= DATE_TRUNC('week', NOW()) AND o.status = 'delivered' THEN o.amount ELSE 0 END), 0) as week_revenue,
        COUNT(CASE WHEN o.date >= DATE_TRUNC('week', NOW()) THEN 1 END) as week_orders,
        -- This month
        COALESCE(SUM(CASE WHEN o.date >= DATE_TRUNC('month', NOW()) AND o.status = 'delivered' THEN o.amount ELSE 0 END), 0) as month_revenue,
        COUNT(CASE WHEN o.date >= DATE_TRUNC('month', NOW()) THEN 1 END) as month_orders,
        -- Last month
        COALESCE(SUM(CASE WHEN o.date >= DATE_TRUNC('month', NOW() - INTERVAL '1 month') AND o.date < DATE_TRUNC('month', NOW()) AND o.status = 'delivered' THEN o.amount ELSE 0 END), 0) as last_month_revenue,
        COUNT(CASE WHEN o.date >= DATE_TRUNC('month', NOW() - INTERVAL '1 month') AND o.date < DATE_TRUNC('month', NOW()) THEN 1 END) as last_month_orders
      FROM orders o
    `);

    // Top clients this month
    const { rows: topClients } = await pool.query(`
      SELECT 
        COALESCE(c.name, o.client_id) as name,
        COUNT(*) as orders,
        COALESCE(SUM(o.amount), 0) as revenue
      FROM orders o
      LEFT JOIN clients c ON o.client_id = c.id
      WHERE o.date >= DATE_TRUNC('month', NOW())
        AND o.status = 'delivered'
      GROUP BY COALESCE(c.name, o.client_id)
      ORDER BY revenue DESC
      LIMIT 3
    `);

    res.json({ ...rows[0], top_clients: topClients });
  } catch(err) { res.status(500).json({ error: err.message }); }
});
// Get orders linked to an invoice
router.get('/invoices/:id/orders', async (req, res) => {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS invoice_orders (
        invoice_id INTEGER, order_id VARCHAR(100),
        PRIMARY KEY (invoice_id, order_id)
      )
    `);
    // Check if invoice has explicit orders linked
    const { rows: linked } = await pool.query(
      `SELECT order_id FROM invoice_orders WHERE invoice_id = $1`,
      [req.params.id]
    );
    if (linked.length > 0) {
      // Return explicitly linked orders
      const ids = linked.map(r => r.order_id);
      const { rows } = await pool.query(
        `SELECT o.*, c.name as client_name FROM orders o LEFT JOIN clients c ON o.client_id = c.id WHERE o.id = ANY($1)`,
        [ids]
      );
      return res.json({ orders: rows, explicit: true });
    }
    // Fall back to date range query
    const { rows: invRows } = await pool.query(
      `SELECT i.*, COALESCE(c.client_group, i.client_id) as client_group FROM invoices i LEFT JOIN clients c ON i.client_id = c.id WHERE i.id = $1`,
      [req.params.id]
    );
    if (invRows.length === 0) return res.json({ orders: [], explicit: false });
    const inv = invRows[0];
    const { rows } = await pool.query(`
      SELECT o.*, c.name as client_name FROM orders o
      LEFT JOIN clients c ON o.client_id = c.id
      WHERE c.client_group = $1 AND o.status = 'delivered'
        AND o.date >= $2 AND o.date <= $3
      ORDER BY o.date ASC
    `, [inv.client_group, inv.date_from, inv.date_to]);
    res.json({ orders: rows, explicit: false });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

// Add order to invoice
router.post('/invoices/:id/orders', async (req, res) => {
  try {
    const { order_id } = req.body;
    await pool.query(`CREATE TABLE IF NOT EXISTS invoice_orders (invoice_id INTEGER, order_id VARCHAR(100), PRIMARY KEY (invoice_id, order_id))`);
    
    // Get current orders for this invoice (explicit or from date range)
    const existingRes = await fetch(`http://localhost:${process.env.PORT || 3000}/api/invoices/${req.params.id}/orders`);
    const existing = await existingRes.json();
    
    // If not yet explicit, copy current date-range orders to invoice_orders first
    if (!existing.explicit) {
      for (const o of existing.orders) {
        await pool.query(`INSERT INTO invoice_orders VALUES ($1,$2) ON CONFLICT DO NOTHING`, [req.params.id, o.id]);
      }
    }
    // Add the new order
    await pool.query(`INSERT INTO invoice_orders VALUES ($1,$2) ON CONFLICT DO NOTHING`, [req.params.id, order_id]);
    
    // Recalculate totals
    await recalcInvoice(req.params.id);
    res.json({ success: true });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

// Remove order from invoice
router.delete('/invoices/:id/orders/:order_id', async (req, res) => {
  try {
    await pool.query(`CREATE TABLE IF NOT EXISTS invoice_orders (invoice_id INTEGER, order_id VARCHAR(100), PRIMARY KEY (invoice_id, order_id))`);
    
    const existingRes = await fetch(`http://localhost:${process.env.PORT || 3000}/api/invoices/${req.params.id}/orders`);
    const existing = await existingRes.json();
    
    if (!existing.explicit) {
      for (const o of existing.orders) {
        await pool.query(`INSERT INTO invoice_orders VALUES ($1,$2) ON CONFLICT DO NOTHING`, [req.params.id, o.id]);
      }
    }
    await pool.query(`DELETE FROM invoice_orders WHERE invoice_id=$1 AND order_id=$2`, [req.params.id, req.params.order_id]);
    await recalcInvoice(req.params.id);
    res.json({ success: true });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

// Helper to recalculate invoice totals
async function recalcInvoice(invoiceId) {
  const { rows } = await pool.query(`
    SELECT o.amount FROM orders o
    INNER JOIN invoice_orders io ON o.id = io.order_id
    WHERE io.invoice_id = $1
  `, [invoiceId]);
  const subtotal = rows.reduce((s, r) => s + parseFloat(r.amount || 0), 0);
  const tps   = subtotal * 0.05;
  const tvq   = subtotal * 0.09975;
  const total = subtotal + tps + tvq;
  await pool.query(`UPDATE invoices SET subtotal=$1, tps=$2, tvq=$3, total=$4 WHERE id=$5`,
    [subtotal.toFixed(2), tps.toFixed(2), tvq.toFixed(2), total.toFixed(2), invoiceId]);
}
// Search orders for invoice management
router.get('/orders/search', async (req, res) => {
  try {
    const { q } = req.query;
    const { rows } = await pool.query(`
      SELECT o.*, c.name as client_name FROM orders o
      LEFT JOIN clients c ON o.client_id = c.id
      WHERE o.id ILIKE $1 OR o.address ILIKE $1
      ORDER BY o.date DESC LIMIT 20
    `, [`%${q}%`]);
    res.json(rows);
  } catch(err) { res.status(500).json({ error: err.message }); }
});
// Recalculate local invoice totals from orders
router.post('/invoices/:id/recalculate', async (req, res) => {
  try {
    await pool.query(`CREATE TABLE IF NOT EXISTS invoice_orders (invoice_id INTEGER, order_id VARCHAR(100), PRIMARY KEY (invoice_id, order_id))`);
    
    const { rows: invRows } = await pool.query(
      `SELECT i.*, COALESCE(c.client_group, i.client_id) as client_group FROM invoices i LEFT JOIN clients c ON i.client_id = c.id WHERE i.id = $1`,
      [req.params.id]
    );
    if (!invRows.length || invRows[0].type !== 'local') return res.json({ success: false });
    const inv = invRows[0];

    // Get orders (explicit or date range)
    const { rows: linked } = await pool.query(`SELECT order_id FROM invoice_orders WHERE invoice_id = $1`, [req.params.id]);
    let orders = [];
    if (linked.length > 0) {
      const { rows } = await pool.query(`SELECT * FROM orders WHERE id = ANY($1)`, [linked.map(r => r.order_id)]);
      orders = rows;
    } else {
      const { rows } = await pool.query(`
        SELECT o.* FROM orders o
        LEFT JOIN clients c ON o.client_id = c.id
        WHERE c.client_group = $1 AND o.status = 'delivered'
          AND o.date >= $2 AND o.date <= $3
      `, [inv.client_group, inv.date_from, inv.date_to]);
      orders = rows;
    }

        // Only recalculate if orders exist — don't zero out manual invoices
    if (orders.length === 0) {
      console.log(`⚠️ No orders for invoice ${invoiceId} — skipping recalculate to preserve manual amount`);
      return;
    }
    const subtotal = orders.reduce((sum, o) => sum + parseFloat(o.amount || 0), 0);
    const tps   = subtotal * 0.05;
    const tvq   = subtotal * 0.09975;
    const total = subtotal + tps + tvq;

    await pool.query(
      `UPDATE invoices SET subtotal=$1, tps=$2, tvq=$3, total=$4 WHERE id=$5`,
      [subtotal.toFixed(2), tps.toFixed(2), tvq.toFixed(2), total.toFixed(2), req.params.id]
    );
    res.json({ success: true, subtotal, tps, tvq, total });
  } catch(err) { res.status(500).json({ error: err.message }); }
});
// Google Sheets webhook
router.post('/webhook/google-sheets', async (req, res) => {
  try {
    const order = req.body;
    console.log('Google Sheets order received:', order.id);

    const orderId = order.id || `DEL-${new Date().getFullYear()}-GS-${Date.now()}`;

        // Try to match client by email first (always takes priority)
    const GS_EMAIL_MAP = {
      's299pc@staples.com':           'beg_ops',
      'sebastien.gilbert@staples.ca': 'client_6229',
      'cindy.choquette@staples.ca':   'client_6199',
      'patricia.ramos@staples.ca':    'staples_canada_patricia',
      'ashraf.alsarraf@staples.ca':        'client_6234',
      'marie-france.tanguay@staples.ca':   'staples_marie_france',
      'tanya@jonarts.com':                 'jonarts_ops',
      'orders@jonarts.ca':                 'jonarts_ops',
      'accounting@jonarts.com':            'jonarts_finance',
      'aebath@gmail.com':                  'aebath',
      'sstgermain@napacanada.com':         'uap',
    };
    let clientId = null;
    if (order.billing_email && GS_EMAIL_MAP[order.billing_email.toLowerCase()]) {
      const mappedId = GS_EMAIL_MAP[order.billing_email.toLowerCase()];
      const { rows: clientCheck } = await pool.query('SELECT id FROM clients WHERE id = $1', [mappedId]);
      if (clientCheck.length > 0) clientId = mappedId;
    }
    if (!clientId && order.store_number) {
      const { rows } = await pool.query("SELECT id FROM clients WHERE name ILIKE $1", [`%${order.store_number}%`]);
      if (rows.length > 0) clientId = rows[0].id;
    }
    if (!clientId && order.billing_email) {
      const { rows } = await pool.query('SELECT id FROM clients WHERE LOWER(email) = LOWER($1)', [order.billing_email]);
      if (rows.length > 0) clientId = rows[0].id;
    }
    if (!clientId) {
      const clientName = order.to_business_name || order.billing_email || 'Google Sheets Order';
      const newClientId = `gs_client_${Date.now()}`;
      await pool.query(`
        INSERT INTO clients (id, name, email, language, signoff)
        VALUES ($1, $2, $3, 'fr', 'MERCI DE VOTRE CONFIANCE!')
        ON CONFLICT (id) DO NOTHING
      `, [newClientId, clientName, order.billing_email || '']);
      clientId = newClientId;
    }

    const notes = [
      order.notes && `Notes: ${order.notes}`,
      order.store_number && `Store: ${order.store_number}`,
      order.po_number && `PO#: ${order.po_number}`,
      order.type_boite && `Item: ${order.type_boite}`,
      order.requested_delivery_time && `Requested delivery time: ${order.requested_delivery_time}`,
      order.from_associate_name && `From: ${order.from_associate_name}${order.from_associate_phone ? ` (${order.from_associate_phone})` : ''}`,
      order.pickup_location && `Pickup: ${order.pickup_location}`,
      order.from_pickup_date && `Pickup date: ${order.from_pickup_date}`,
      order.to_dropoff_date && `Dropoff date: ${order.to_dropoff_date}`,
    ].filter(Boolean).join(' | ');

    const str = (val, max = 100) => String(val || '').substring(0, max);

    await pool.query(`
      INSERT INTO orders (id, client_id, address, boxes, amount, status, date, notes,
        billing_email, pickup_location, from_associate_name,
        to_associate_name, to_business_name, to_business_phone,
        po_number, requested_delivery_time, store_number, type_boite,
        to_dropoff_date, from_pickup_date)
      VALUES ($1,$2,$3,$4,$5,'waiting',(NOW() AT TIME ZONE 'America/Toronto')::date,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
      ON CONFLICT (id) DO NOTHING
    `, [
      orderId,
      clientId,
      str(order.address || 'Address pending', 255),
      1,
      0,
      notes,
      str(order.billing_email, 100),
      str(order.pickup_location, 255),
      str(order.from_associate_name, 100),
      str(order.to_associate_name, 100),
      str(order.to_business_name, 100),
      str(order.to_business_phone, 50),
      str(order.po_number, 50),
      str(order.requested_delivery_time, 20),
      str(order.store_number, 50),
      str(order.type_boite, 50),
      str(order.to_dropoff_date, 20),
      str(order.from_pickup_date, 20),
    ]);

    // Notify admins
    try {
      const { notifyAdmins } = await import('./pushNotifications.js');
      await notifyAdmins('📦 New order (Google Sheets)', `${orderId} · ${order.address}`, { url: '/admin' });
    } catch(e) {}

    console.log(`✅ Google Sheets order: ${orderId}`);
    res.json({ success: true, order_id: orderId });
  } catch(err) {
    console.error('❌ Google Sheets webhook error:', err);
    res.status(500).json({ error: err.message });
  }
});
// Edit contract invoice days/route
router.patch('/invoices/:id/edit-contract', async (req, res) => {
  try {
    const { days, route, hours } = req.body;
    await pool.query(
      `UPDATE invoices SET days=$1, route=$2, hours=COALESCE($3, hours) WHERE id=$4`,
      [days, route, hours != null ? parseFloat(hours) : null, req.params.id]
    );
    // Recalculate server-side so extras are always included
    await recalcContractInvoice(req.params.id);
    const { rows } = await pool.query(`SELECT * FROM invoices WHERE id = $1`, [req.params.id]);
    res.json({ success: true, invoice: rows[0] });
  } catch(err) { res.status(500).json({ error: err.message }); }
});
// Get extra fees for an invoice
router.get('/invoices/:id/extras', async (req, res) => {
  try {
    await pool.query(`CREATE TABLE IF NOT EXISTS invoice_extras (
      id SERIAL PRIMARY KEY,
      invoice_id INTEGER NOT NULL,
      description VARCHAR(200) NOT NULL,
      amount NUMERIC(10,2) NOT NULL,
      created_at TIMESTAMP DEFAULT NOW()
    )`);
    const { rows } = await pool.query(
      `SELECT * FROM invoice_extras WHERE invoice_id = $1 ORDER BY created_at ASC`,
      [req.params.id]
    );
    res.json(rows);
  } catch(err) { res.status(500).json({ error: err.message }); }
});

// Add extra fee to invoice
router.post('/invoices/:id/extras', async (req, res) => {
  try {
    await pool.query(`CREATE TABLE IF NOT EXISTS invoice_extras (
      id SERIAL PRIMARY KEY,
      invoice_id INTEGER NOT NULL,
      description VARCHAR(200) NOT NULL,
      amount NUMERIC(10,2) NOT NULL,
      created_at TIMESTAMP DEFAULT NOW()
    )`);
    const { description, amount } = req.body;
    const priorExtras = await sumExtras(req.params.id);
    await pool.query(
      `INSERT INTO invoice_extras (invoice_id, description, amount) VALUES ($1, $2, $3)`,
      [req.params.id, description, parseFloat(amount)]
    );
    // Recalculate invoice total
    await recalcContractInvoice(req.params.id, priorExtras);
    res.json({ success: true });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

// Delete extra fee
router.delete('/invoices/:id/extras/:extraId', async (req, res) => {
  try {
    const priorExtras = await sumExtras(req.params.id);
    await pool.query(`DELETE FROM invoice_extras WHERE id = $1 AND invoice_id = $2`,
      [req.params.extraId, req.params.id]);
    await recalcContractInvoice(req.params.id, priorExtras);
    res.json({ success: true });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

// Recalculate contract invoice totals including extras
async function sumExtras(invoiceId) {
  const { rows } = await pool.query(
    `SELECT COALESCE(SUM(amount), 0) AS s FROM invoice_extras WHERE invoice_id = $1`, [invoiceId]
  );
  return parseFloat(rows[0].s);
}

// priorExtrasTotal: extras total *before* the change, used to recover the UAP
// base for older invoices that don't have hours stored yet.
async function recalcContractInvoice(invoiceId, priorExtrasTotal = null) {
  const { rows: inv } = await pool.query(`SELECT * FROM invoices WHERE id = $1`, [invoiceId]);
  if (!inv.length) return;
  const extrasTotal = await sumExtras(invoiceId);
  let baseSubtotal;
  if (isUapClient(inv[0].client_id)) {
    // UAP stores: hours × $24
    let hours = inv[0].hours != null ? parseFloat(inv[0].hours) : null;
    if (hours == null) {
      const prior = priorExtrasTotal != null ? priorExtrasTotal : extrasTotal;
      hours = Math.round(((parseFloat(inv[0].subtotal || 0) - prior) / 24) * 100) / 100;
      await pool.query(`UPDATE invoices SET hours = $1 WHERE id = $2`, [hours, invoiceId]);
    }
    baseSubtotal = hours * 24;
  } else {
    baseSubtotal = parseFloat(inv[0].days || 5) * (inv[0].route === 'ontario' ? 749.99 : 585.00);
  }
  const subtotal = baseSubtotal + extrasTotal;
  const tps = subtotal * 0.05;
  const tvq = subtotal * 0.09975;
  const total = subtotal + tps + tvq;
  await pool.query(
    `UPDATE invoices SET subtotal=$1, tps=$2, tvq=$3, total=$4 WHERE id=$5`,
    [subtotal.toFixed(2), tps.toFixed(2), tvq.toFixed(2), total.toFixed(2), invoiceId]
  );
}
// Set/change client on invoice
router.patch('/invoices/:id/set-client', async (req, res) => {
  try {
    const { client_id } = req.body;
    await pool.query(`UPDATE invoices SET client_id = $1 WHERE id = $2`, [client_id || null, req.params.id]);
    res.json({ success: true });
  } catch(err) { res.status(500).json({ error: err.message }); }
});
router.delete('/invoices/:id/delete-pdf', async (req, res) => {
  try {
    await pool.query(`UPDATE invoices SET pdf_url = NULL WHERE id = $1`, [req.params.id]);
    res.json({ success: true });
  } catch(err) { res.status(500).json({ error: err.message }); }
});
// Update PO number on invoice
router.patch('/invoices/:id/po-number', async (req, res) => {
  try {
    const { po_number } = req.body;
    await pool.query(`UPDATE invoices SET po_number = $1 WHERE id = $2`, [po_number || null, req.params.id]);
    res.json({ success: true });
  } catch(err) { res.status(500).json({ error: err.message }); }
});
// Clock in
router.post('/drivers/:id/clock-in', async (req, res) => {
  try {
    await pool.query(
      `UPDATE drivers SET on_duty = true, clocked_in_at = NOW(), clocked_out_at = NULL WHERE id = $1`,
      [req.params.id]
    );
    res.json({ success: true });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

// Clock out
router.post('/drivers/:id/clock-out', async (req, res) => {
  try {
    await pool.query(
      `UPDATE drivers SET on_duty = false, clocked_out_at = NOW(), last_lat = NULL, last_lng = NULL, location_updated_at = NULL WHERE id = $1`,
      [req.params.id]
    );
    res.json({ success: true });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

// Get driver duty status
router.get('/drivers/:id/duty-status', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT on_duty, clocked_in_at, clocked_out_at FROM drivers WHERE id = $1`,
      [req.params.id]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Driver not found' });
    res.json(rows[0]);
  } catch(err) { res.status(500).json({ error: err.message }); }
});
export default router;

// ── GMAIL AUTO-MATCHING ───────────────────────────────────

router.post('/gmail/check', async (req, res) => {
  try {
    const { checkGmailRemittances } = await import('./gmail.js');
    const results = await checkGmailRemittances();
    res.json(results);
  } catch (err) {
    console.error('Gmail check error:', err);
    res.status(500).json({ error: err.message });
  }
});

router.get('/gmail/status', async (req, res) => {
  res.json({
    configured: !!(process.env.GMAIL_USER && process.env.GMAIL_APP_PASSWORD),
    email: process.env.GMAIL_USER || null,
  });
});
// ── ORDER CLIENT REASSIGN ─────────────────────────────────

router.post('/orders/:id/reassign-client', async (req, res) => {
  try {
    const { id } = req.params;
    const { client_id } = req.body;
    if (!client_id) return res.status(400).json({ error: 'client_id required' });
    const { rows } = await pool.query(
      'UPDATE orders SET client_id = $1 WHERE id = $2 RETURNING id, client_id',
      [client_id, id]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Order not found' });
    res.json({ success: true, order: rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── WOOCOMMERCE IMPORT ────────────────────────────────────

router.post('/import/woocommerce', async (req, res) => {
  try {
    const { month, year } = req.body;
    const targetMonth = month || new Date().getMonth() + 1;
    const targetYear  = year  || new Date().getFullYear();

    const WC_URL     = 'https://transporteurnationalmc.com/wp-json/wc/v3';
    const WC_KEY     = 'ck_dbc25f00ebbcd23ae64695dbc38145ad50fd65a9';
    const WC_SECRET  = 'cs_ee1eaa98cacd62619dd0e67f2c719a848ae864c6';
    const auth       = Buffer.from(`${WC_KEY}:${WC_SECRET}`).toString('base64');

    // Date range for the month
    const dateMin = `${targetYear}-${String(targetMonth).padStart(2,'0')}-01T00:00:00`;
    const dateMax = `${targetYear}-${String(targetMonth).padStart(2,'0')}-31T23:59:59`;

    console.log(`📦 Importing WooCommerce orders for ${targetMonth}/${targetYear}...`);

    let allOrders = [];
    let page = 1;
    let hasMore = true;

    // Fetch all pages
    while (hasMore) {
      const url = `${WC_URL}/orders?after=${dateMin}&before=${dateMax}&per_page=100&page=${page}&status=any`;
      const response = await fetch(url, {
        headers: { 'Authorization': `Basic ${auth}`, 'Content-Type': 'application/json' }
      });

      if (!response.ok) {
        const err = await response.text();
        return res.status(400).json({ error: `WooCommerce API error: ${err}` });
      }

      const orders = await response.json();
      if (orders.length === 0) { hasMore = false; break; }
      allOrders = [...allOrders, ...orders];
      page++;
      if (orders.length < 100) hasMore = false;
    }

    console.log(`📦 Found ${allOrders.length} orders to import`);

    let imported = 0, skipped = 0, errors = 0;
    const results = [];

    // Ensure columns exist
    try {
      await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS billing_name VARCHAR(100)`);
      await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS billing_email VARCHAR(100)`);
      await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS billing_phone VARCHAR(50)`);
      await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS notes TEXT`);
      await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS pickup_location TEXT`);
      await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS from_associate_name VARCHAR(100)`);
      await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS to_associate_name VARCHAR(100)`);
      await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS to_business_name VARCHAR(100)`);
      await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS to_business_phone VARCHAR(50)`);
      await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS po_number VARCHAR(50)`);
      await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS requested_delivery_time VARCHAR(20)`);
      await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS store_number VARCHAR(50)`);
      await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS type_boite VARCHAR(50)`);
      await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS to_dropoff_date VARCHAR(20)`);
      await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS from_pickup_date VARCHAR(20)`);
    } catch(e) {}

    for (const order of allOrders) {
      try {
        if (isEmptyWooOrder(order)) { try { await recordBlankAttempt(order, { alert: false }); } catch(e) {} skipped++; continue; }
        try { await rememberCustomerIp(order); } catch(e) {}
        const wcOrderId = order.id;
        const orderId   = `DEL-${targetYear}-${String(wcOrderId).padStart(4,'0')}`;

        // Extract meta_data custom fields
        const meta = {};
        if (order.meta_data) {
          order.meta_data.forEach(m => { meta[m.key] = m.value; });
        }

        const billing  = order.billing  || {};
        const shipping = order.shipping || {};

        // Delivery address — prefer To_dropoff_location
        const dropoff = meta['To_dropoff_location'] || '';
        const shippingAddr = [shipping.address_1, shipping.city, shipping.state].filter(Boolean).join(', ');
        const billingAddr  = [billing.address_1,  billing.city,  billing.state].filter(Boolean).join(', ');
        const address = dropoff || shippingAddr || billingAddr || 'Address pending';

        const amount   = parseFloat(meta['Ville_prix'] || order.total || 0);
        const boxes    = parseInt(meta['Quantite'] || '1') || 1;
        const notes    = meta['Delivery_order_notes'] || order.customer_note || '';
        const storeNum = meta['Store_number'] || '';
        const poNum    = meta['Po_number']    || '';
        const typeBoite= meta['Type_boite']   || '';
        const toTime   = meta['To_delivered_time'] || '';
        const toDate   = meta['To_dropoff_date']   || '';
        const fromDate = meta['From_pickup_date']   || '';
        const fromName = meta['From_associate_name']|| '';
        const fromPhone= meta['From_associate_phone']|| '';
        const toName   = meta['To_associate_name'] || '';
        const toBiz    = meta['To_business_name']  || '';
        const toBizPh  = meta['To_business_phone'] || '';
        const pickupLoc= meta['From_pickup_location'] || '';

        const billingName  = `${billing.first_name||''} ${billing.last_name||''}`.trim() || billing.company || '';
        const billingEmail = meta['Email'] || billing.email || '';
        const billingPhone = fromPhone || billing.phone || '';

        // Order date
        const orderDate = order.date_created
          ? order.date_created.split('T')[0]
          : new Date().toLocaleDateString('en-CA', { timeZone: 'America/Toronto' });

        // Map WC status to our status
        const statusMap = {
          'completed':  'delivered',
          'processing': 'waiting',
          'pending':    'waiting',
          'on-hold':    'waiting',
          'cancelled':  'waiting',
          'refunded':   'waiting',
        };
        const status = statusMap[order.status] || 'waiting';

        // Match client — email map takes priority (same as webhook handler)
        const EMAIL_CLIENT_MAP = {
          's299pc@staples.com':           'beg_ops',
          'sebastien.gilbert@staples.ca': 'client_6229',
          'cindy.choquette@staples.ca':   'client_6199',
          'patricia.ramos@staples.ca':    'staples_canada_patricia',
          'ashraf.alsarraf@staples.ca':        'client_6234',
          'marie-france.tanguay@staples.ca':   'staples_marie_france',
          'tanya@jonarts.com':                 'jonarts_ops',
          'orders@jonarts.ca':                 'jonarts_ops',
          'accounting@jonarts.com':            'jonarts_finance',
          'aebath@gmail.com':                  'aebath',
        };
        let clientId = null;
        if (billingEmail && EMAIL_CLIENT_MAP[billingEmail.toLowerCase()]) {
          const mappedId = EMAIL_CLIENT_MAP[billingEmail.toLowerCase()];
          const { rows: clientCheck } = await pool.query('SELECT id FROM clients WHERE id = $1', [mappedId]);
          if (clientCheck.length > 0) clientId = mappedId;
        }
        if (!clientId && storeNum) {
          const { rows } = await pool.query("SELECT id FROM clients WHERE name ILIKE $1", [`%${storeNum}%`]);
          if (rows.length > 0) clientId = rows[0].id;
        }
        if (!clientId && billingEmail) {
          const { rows } = await pool.query('SELECT id FROM clients WHERE LOWER(email) = LOWER($1)', [billingEmail]);
          if (rows.length > 0) clientId = rows[0].id;
        }
        if (!clientId) {
          const clientName = toBiz || billing.company || billingName || billingEmail || 'New Client';
          const newClientId = `client_wc_${wcOrderId}`;
          await pool.query(`
            INSERT INTO clients (id, name, address, email, language, signoff)
            VALUES ($1, $2, $3, $4, 'fr', 'MERCI DE VOTRE CONFIANCE!')
            ON CONFLICT (id) DO NOTHING
          `, [newClientId, clientName, address, billingEmail]);
          clientId = newClientId;
        }

        // Insert order — skip if already exists
        const { rows } = await pool.query(`
          INSERT INTO orders (
            id, client_id, address, boxes, amount, status, date, notes,
            billing_name, billing_email, billing_phone, pickup_location,
            from_associate_name, to_associate_name, to_business_name, to_business_phone,
            po_number, requested_delivery_time, store_number, type_boite,
            to_dropoff_date, from_pickup_date
          ) VALUES (
            $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22
          )
          ON CONFLICT (id) DO NOTHING
          RETURNING id
        `, [
          orderId, clientId, address, boxes, amount, status, orderDate, notes,
          billingName, billingEmail, billingPhone, pickupLoc,
          fromName, toName, toBiz, toBizPh,
          poNum, toTime, storeNum, typeBoite,
          toDate, fromDate
        ]);

        if (rows.length > 0) {
          imported++;
          results.push({ id: orderId, status, address, amount });
        } else {
          skipped++;
        }
      } catch(e) {
        console.error(`Error importing order ${order.id}:`, e.message);
        errors++;
      }
    }

    console.log(`✅ Import complete: ${imported} imported, ${skipped} skipped, ${errors} errors`);
    res.json({ success: true, total: allOrders.length, imported, skipped, errors, sample: results.slice(0,5) });
  } catch (err) {
    console.error('Import error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ── CLIENT PORTAL SETUP ───────────────────────────────────

router.post('/setup/clients', async (req, res) => {
  try {
    // Add role column if not exists
    await pool.query(`ALTER TABLE clients ADD COLUMN IF NOT EXISTS role VARCHAR(20) DEFAULT 'ops'`);
    await pool.query(`ALTER TABLE clients ADD COLUMN IF NOT EXISTS password VARCHAR(100)`);

    const clients = [
      // Jonarts
      { id:'jonarts_ops',     name:'Jonarts Printing',     email:'tanya@jonarts.com',          password:'jonarts2026', role:'ops',     clientGroup:'jonarts' },
      { id:'jonarts_finance', name:'Jonarts Printing',     email:'accounting@jonarts.com',      password:'jonarts2026', role:'finance', clientGroup:'jonarts' },
      // Bureau en Gros
      { id:'beg_ops',         name:'Bureau en Gros #299',  email:'s299pc@staples.com',          password:'staples2026', role:'ops',     clientGroup:'beg' },
      { id:'beg_finance1',    name:'Bureau en Gros #299',  email:'yves.courteau@staples.ca',    password:'staples2026', role:'finance', clientGroup:'beg' },
      { id:'beg_finance2',    name:'Bureau en Gros #299',  email:'lise.fortin@staples.ca',      password:'staples2026', role:'finance', clientGroup:'beg' },
      // A&E Bath
      { id:'aebath_finance1', name:'A&E Bath and Shower',  email:'accounting@aebath.com',       password:'aebath2026',  role:'finance', clientGroup:'aebath' },
      { id:'aebath_finance2', name:'A&E Bath and Shower',  email:'nicolas@aebath.com',          password:'aebath2026',  role:'finance', clientGroup:'aebath' },
    ];

    for (const c of clients) {
      await pool.query(`
        INSERT INTO clients (id, name, email, password, role, language, signoff, active)
        VALUES ($1, $2, $3, $4, $5, 'fr', 'MERCI DE VOTRE CONFIANCE!', true)
        ON CONFLICT (id) DO UPDATE SET
          email = EXCLUDED.email,
          password = EXCLUDED.password,
          role = EXCLUDED.role,
          name = EXCLUDED.name
      `, [c.id, c.name, c.email, c.password, c.role]);
    }

    // Add client_group column to link logins to the same company
    await pool.query(`ALTER TABLE clients ADD COLUMN IF NOT EXISTS client_group VARCHAR(50)`);
    for (const c of clients) {
      await pool.query(`UPDATE clients SET client_group = $1 WHERE id = $2`, [c.clientGroup, c.id]);
    }

    res.json({ success: true, message: `${clients.length} client logins configured` });
  } catch(err) {
    res.status(500).json({ error: err.message });
  }
});

// Updated client login — returns role and client_group
router.post('/auth/client-login', async (req, res) => {
  try {
    const { email, password } = req.body;
    const { rows } = await pool.query(
      `SELECT id, name, email, role, client_group, language, signoff 
       FROM clients 
       WHERE LOWER(email) = LOWER($1) AND password = $2 AND active = true`,
      [email, password]
    );
    if (rows.length === 0) return res.status(401).json({ error: 'Invalid credentials' });
    res.json({ success: true, client: rows[0] });
  } catch(err) {
    res.status(500).json({ error: err.message });
  }
});

// Get orders for a client group
router.get('/client/orders', async (req, res) => {
  try {
    const { client_group, period } = req.query;
    let dateFilter = '';
    if (period === 'today')  dateFilter = `AND o.date = (NOW() AT TIME ZONE 'America/Toronto')::date`;
    if (period === '7days')  dateFilter = `AND o.date >= (NOW() AT TIME ZONE 'America/Toronto')::date - INTERVAL '7 days'`;
    if (period === 'month')  dateFilter = `AND o.date >= DATE_TRUNC('month', (NOW() AT TIME ZONE 'America/Toronto')::date)`;

    const { rows } = await pool.query(`
      SELECT o.*, d.name as driver_name, d.color as driver_color, d.initials as driver_initials
      FROM orders o
      LEFT JOIN drivers d ON o.driver_id = d.id
      LEFT JOIN clients c ON o.client_id = c.id
      WHERE (c.client_group = $1 OR o.client_id = $1 OR LOWER(o.billing_email) IN (
  SELECT LOWER(email) FROM clients WHERE client_group = $1
)) ${dateFilter}
      ORDER BY o.date DESC, o.created_at DESC
    `, [client_group]);
    res.json(rows);
  } catch(err) {
    res.status(500).json({ error: err.message });
  }
});

// Get invoices for a client group
router.get('/client/invoices', async (req, res) => {
  try {
    const { client_group, status } = req.query;
    let statusFilter = '';
    if (status && status !== 'all') statusFilter = `AND i.status = '${status}'`;

    const { rows } = await pool.query(`
      SELECT i.*, c.name as client_name
      FROM invoices i
      LEFT JOIN clients c ON i.client_id = c.id
      WHERE c.client_group = $1 ${statusFilter}
      ORDER BY i.created_at DESC
    `, [client_group]);
    res.json(rows);
  } catch(err) {
    res.status(500).json({ error: err.message });
  }
});

// ── PDF UPLOAD ────────────────────────────────────────────

router.post('/invoices/:id/upload-pdf', async (req, res) => {
  try {
    const { pdfBase64 } = req.body;
    
    const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
    const apiKey    = process.env.CLOUDINARY_API_KEY;
    const apiSecret = process.env.CLOUDINARY_API_SECRET;

    if (!cloudName || !apiKey || !apiSecret) {
      return res.status(500).json({ error: 'Cloudinary not configured' });
    }

    const timestamp = Math.round(Date.now() / 1000);
    const publicId  = `invoices/invoice_${req.params.id}`;
    
    // SHA1 signature required by Cloudinary
    const { createHash } = await import('crypto');
    const sigStr   = `public_id=${publicId}&timestamp=${timestamp}${apiSecret}`;
    const signature = createHash('sha1').update(sigStr).digest('hex');

    // Build multipart body manually
    const boundary = '----FormBoundary' + Math.random().toString(36).slice(2);
    const fields = {
      file: `data:application/pdf;base64,${pdfBase64}`,
      public_id: publicId,
      timestamp: String(timestamp),
      api_key: apiKey,
      signature,
    };

    let body = '';
    for (const [key, value] of Object.entries(fields)) {
      body += `--${boundary}\r\n`;
      body += `Content-Disposition: form-data; name="${key}"\r\n\r\n`;
      body += `${value}\r\n`;
    }
    body += `--${boundary}--\r\n`;

    const uploadRes = await fetch(
      `https://api.cloudinary.com/v1_1/${cloudName}/raw/upload`,
      {
        method: 'POST',
        headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
        body,
      }
    );

    const uploadData = await uploadRes.json();

    if (!uploadRes.ok || uploadData.error) {
      console.error('Cloudinary error:', JSON.stringify(uploadData));
      return res.status(400).json({ error: uploadData.error?.message || 'Upload failed' });
    }

    await pool.query(`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS pdf_url TEXT`);
    await pool.query(`UPDATE invoices SET pdf_url = $1 WHERE id = $2`, [uploadData.secure_url, req.params.id]);

    res.json({ success: true, pdf_url: uploadData.secure_url });
  } catch(err) {
    console.error('PDF upload error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ── CREATE JULY INVOICES ──────────────────────────────────
router.post('/setup/create-invoices', async (req, res) => {
  try {
    const invoices = [
      { id:586, client_id:'jonarts_ops',   type:'local',    route:null,       date_from:'2026-07-01', date_to:'2026-07-01', days:null, subtotal:254.97,  tps:12.75,  tvq:25.43,  total:293.15  },
      { id:590, client_id:'beg_ops',       type:'contract', route:'ontario',  date_from:'2026-06-29', date_to:'2026-07-03', days:5,    subtotal:3749.95, tps:187.50, tvq:374.06, total:4311.51 },
      { id:591, client_id:'beg_ops',       type:'contract', route:'quebec',   date_from:'2026-06-29', date_to:'2026-07-03', days:5,    subtotal:2925.00, tps:146.25, tvq:291.77, total:3363.02 },
      { id:592, client_id:'beg_ops',       type:'local',    route:null,       date_from:'2026-06-15', date_to:'2026-06-30', days:null, subtotal:1207.77, tps:60.39,  tvq:120.47, total:1388.63 },
      { id:593, client_id:'beg_ops',       type:'contract', route:'ontario',  date_from:'2026-07-06', date_to:'2026-07-10', days:5,    subtotal:3749.95, tps:187.50, tvq:374.06, total:4311.51 },
      { id:594, client_id:'beg_ops',       type:'contract', route:'quebec',   date_from:'2026-07-06', date_to:'2026-07-10', days:5,    subtotal:2925.00, tps:146.25, tvq:291.77, total:3363.02 },
      { id:595, client_id:'jonarts_ops',   type:'local',    route:null,       date_from:'2026-07-01', date_to:'2026-07-17', days:null, subtotal:127.48,  tps:6.37,   tvq:12.72,  total:146.57  },
      { id:597, client_id:'beg_ops',       type:'contract', route:'ontario',  date_from:'2026-07-13', date_to:'2026-07-17', days:5,    subtotal:3749.95, tps:187.50, tvq:374.06, total:4311.51 },
      { id:598, client_id:'beg_ops',       type:'contract', route:'quebec',   date_from:'2026-07-13', date_to:'2026-07-17', days:5,    subtotal:2925.00, tps:146.25, tvq:291.77, total:3363.02 },
      { id:599, client_id:'beg_ops',       type:'local',    route:null,       date_from:'2026-07-01', date_to:'2026-07-15', days:null, subtotal:864.83,  tps:43.24,  tvq:86.27,  total:994.34  },
    ];

    let created = 0;
    for (const inv of invoices) {
      const { rows } = await pool.query(`
        INSERT INTO invoices (id, client_id, type, route, date_from, date_to, days, subtotal, tps, tvq, total, status)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'pending')
        ON CONFLICT (id) DO NOTHING
        RETURNING id
      `, [inv.id, inv.client_id, inv.type, inv.route, inv.date_from, inv.date_to, inv.days, inv.subtotal, inv.tps, inv.tvq, inv.total]);
      if (rows.length > 0) created++;
    }

    res.json({ success: true, created, message: `${created} invoices created` });
  } catch(err) {
    res.status(500).json({ error: err.message });
  }
});



