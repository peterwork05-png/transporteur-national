import { UAP_STORES, isUapClient } from './uapStores.js';

const CLIENT_INFO = {
  beg:            { name: 'BUREAU EN GROS #299',  address: '4141, aut. 440\nLaval, Québec H7P 4W6' },
  beg_ops:        { name: 'BUREAU EN GROS #299',  address: '4141, aut. 440\nLaval, Québec H7P 4W6' },
  jonarts:        { name: 'JONARTS PRINTING',      address: '9010 Ave du Parc\nMontréal, QC H2N 1Y8\n1(514) 738-8224 ext 122' },
  aebath:         { name: 'A&E BATH AND SHOWER',   address: '' },
  aebath_manual:  { name: 'A&E BATH AND SHOWER',   address: '' },
  staples_canada: { name: 'STAPLES CANADA',        address: '' },
  client_6229:    { name: 'STAPLES CANADA',        address: '' },
  staples_022:             { name: 'STAPLES 022',            address: '' },
  staples_034:             { name: 'STAPLES 034',            address: '' },
  staples_canada_patricia: { name: 'STAPLES CANADA',         address: '' },
  client_6199:             { name: 'STAPLES CANADA',         address: '' },
  client_6234:             { name: 'STAPLES CANADA',         address: '' },
  staples_marie_france:    { name: 'STAPLES CANADA',         address: '' },
  ...Object.fromEntries(Object.entries(UAP_STORES).map(([id, s]) => [id, { name: s.billName, address: s.billAddress }])),
};

const ROUTE_LABELS = {
  ontario: 'Ontario / Gatineau',
  quebec:  'Québec',
};

const VENDOR_NUMBER = '166301';

export function generateInvoiceHTML(invoice, orders, clientGroup, extras = [], extraPoNumber = null) {
  const clientDefault = CLIENT_INFO[clientGroup] || CLIENT_INFO[invoice.client_id] || { name: invoice.client_name || (clientGroup||'').toUpperCase(), address: '' };
  const client = {
    name:    invoice.bill_to_name    || clientDefault.name,
    address: invoice.bill_to_address || clientDefault.address,
  };
  const dateFrom    = invoice.date_from ? new Date(invoice.date_from).toISOString().split('T')[0] : '';
  const dateTo      = invoice.date_to   ? new Date(invoice.date_to).toISOString().split('T')[0]   : '';
  const fmt         = n => `$${parseFloat(n||0).toLocaleString('en-CA', {minimumFractionDigits:2, maximumFractionDigits:2})}`;
  const isContract  = invoice.type === 'contract';
  const uapStoreId  = isUapClient(invoice.client_id) ? invoice.client_id : (isUapClient(clientGroup) ? clientGroup : null);
  const isUAP       = !!uapStoreId;
  const isStaples   = ['staples_canada','client_6229','staples_canada_patricia','client_6199','client_6234','staples_marie_france'].includes(clientGroup) || ['staples_canada','client_6229','staples_canada_patricia','client_6199','client_6234','staples_marie_france'].includes(invoice.client_id);
  const poNumber    = extraPoNumber || invoice.po_number || '';

  // For local invoices, calculate totals from orders if not stored in DB
  let subtotal = parseFloat(invoice.subtotal || 0);
  if (!isContract && subtotal === 0 && orders && orders.length > 0) {
    subtotal = orders.reduce((sum, o) => sum + parseFloat(o.amount || 0), 0);
  }

  const baseDays    = parseFloat(invoice.days || 5);
  const extrasTotal = (extras || []).reduce((s, e) => s + parseFloat(e.amount || 0), 0);

  if (isContract) {
    if (isUAP) {
      // UAP: hours × $24 + extras. Stored subtotal already includes extras.
      const uapBase = invoice.hours != null
        ? parseFloat(invoice.hours) * 24
        : parseFloat(invoice.subtotal || 0) - extrasTotal;
      subtotal = uapBase + extrasTotal;
    } else {
      // Staples: use hardcoded daily rates
      const baseRate = invoice.route === 'ontario' ? 749.99 : 585.00;
      subtotal = (baseRate * baseDays) + extrasTotal;
    }
  }

  const tps   = subtotal * 0.05;
  const tvq   = subtotal * 0.09975;
  const total = subtotal + tps + tvq;

  // Calculate hours for UAP display
  const uapHours = isUAP
    ? (invoice.hours != null ? parseFloat(invoice.hours) : (subtotal - extrasTotal) / 24).toFixed(2)
    : null;

  const extrasRows = (extras || []).map(e => `
    <tr>
      <td style="padding:8px 12px;border-bottom:1px solid #f0ebe0;font-size:12px">—</td>
      <td style="padding:8px 12px;border-bottom:1px solid #f0ebe0;font-size:12px">${e.description}</td>
      <td style="padding:8px 12px;border-bottom:1px solid #f0ebe0;font-size:12px;text-align:center">—</td>
      <td style="padding:8px 12px;border-bottom:1px solid #f0ebe0;font-size:12px;text-align:right">${fmt(e.amount)}</td>
    </tr>
  `).join('');

  const tableRows = isContract ? `
    <tr>
      <td style="padding:8px 12px;border-bottom:1px solid #f0ebe0;font-size:12px">${dateFrom} – ${dateTo}</td>
      <td style="padding:8px 12px;border-bottom:1px solid #f0ebe0;font-size:12px">
        ${isUAP
          ? `Service de livraison — ${uapHours}h × $24/h (${baseDays} jour${baseDays>1?'s':''})`
          : `Route ${ROUTE_LABELS[invoice.route] || invoice.route} — ${baseDays} jours / days`
        }
      </td>
      <td style="padding:8px 12px;border-bottom:1px solid #f0ebe0;font-size:12px;text-align:center">${isUAP ? uapHours+'h' : baseDays}</td>
      <td style="padding:8px 12px;border-bottom:1px solid #f0ebe0;font-size:12px;text-align:right">${fmt(subtotal - extrasTotal)}</td>
    </tr>
    ${extrasRows}
  ` : (orders || []).map(o => `
    <tr>
      <td style="padding:8px 12px;border-bottom:1px solid #f0ebe0;font-size:12px">${o.date ? new Date(o.date).toISOString().split('T')[0] : ''}</td>
      <td style="padding:8px 12px;border-bottom:1px solid #f0ebe0;font-size:12px">${o.address || ''}</td>
      <td style="padding:8px 12px;border-bottom:1px solid #f0ebe0;font-size:12px;text-align:center">${o.boxes || 1}</td>
      <td style="padding:8px 12px;border-bottom:1px solid #f0ebe0;font-size:12px;text-align:right">${fmt(o.amount)}</td>
    </tr>
  `).join('');

  const colHeader = isContract ? (isUAP ? 'Heures' : 'Jours / Days') : 'Boîtes';

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<style>
  * { margin:0; padding:0; box-sizing:border-box; }
  body { font-family: Arial, sans-serif; color: #1A1208; background: white; }
  .page { width: 816px; min-height: 1056px; padding: 48px; }
</style>
</head>
<body>
<div class="page">

  <table width="100%" style="margin-bottom:40px">
    <tr>
      <td style="vertical-align:top">
        <img src="https://res.cloudinary.com/yty6xjdu/image/upload/v1785448615/Screenshot_2026-07-30_at_5.56.37_PM_spalh4.png" style="height:70px;width:auto;object-fit:contain" alt="Transporteur National MC INC." />
        <div style="font-size:16px;font-weight:bold;color:#1A1208;margin-top:4px">TRANSPORTEUR NATIONAL MC INC.</div>
        <div style="font-size:11px;color:#666;margin-top:8px;line-height:1.8">
          No. d'entreprise 1179231510<br>
          3405 Rue de la licorne<br>
          Terrebonne, Quebec J6X 3Z7<br>
          1-800-410-5330<br>
          transporteurnationalmc@gmail.com
        </div>
      </td>
      <td style="vertical-align:top;text-align:right">
        <div style="font-size:22px;font-weight:bold;color:#C0392B">FACTURE</div>
        <div style="font-size:14px;font-weight:bold;margin-top:8px">No. ${invoice.id}</div>
        <div style="font-size:12px;color:#666;margin-top:4px">${dateFrom} – ${dateTo}</div>
        ${isContract && !isUAP ? `<div style="font-size:11px;color:#C0392B;margin-top:4px;font-weight:bold">Route ${ROUTE_LABELS[invoice.route] || invoice.route}</div>` : ''}
        ${isUAP ? `<div style="font-size:11px;color:#C0392B;margin-top:4px;font-weight:bold">${UAP_STORES[uapStoreId].label}</div>` : ''}
        <div style="font-size:11px;color:#666;margin-top:4px">TPS: 716580816RT0001</div>
        <div style="font-size:11px;color:#666">TVQ: 1231116555TQ0001</div>
      </td>
    </tr>
  </table>

  <div style="height:2px;background:#1A1208;margin-bottom:30px"></div>

  <table width="100%" style="margin-bottom:30px">
    <tr>
      <td style="vertical-align:top">
        <div style="font-size:11px;color:#8B6914;text-transform:uppercase;letter-spacing:1px;margin-bottom:8px">Facturer à / Bill To</div>
        <div style="font-size:14px;font-weight:bold">${client.name}</div>
        ${client.address ? `<div style="font-size:12px;color:#444;margin-top:4px;line-height:1.8;white-space:pre-line">${client.address}</div>` : ''}
      </td>
      ${isStaples ? `
      <td style="vertical-align:top;text-align:right">
        <div style="font-size:12px;color:#444;line-height:2">
          <div><span style="color:#8B6914;font-weight:bold">Vendor #:</span> ${VENDOR_NUMBER}</div>
          ${poNumber ? `<div><span style="color:#8B6914;font-weight:bold">PO #:</span> ${poNumber}</div>` : ''}
        </div>
      </td>
      ` : '<td></td>'}
    </tr>
  </table>

  <table width="100%" style="border-collapse:collapse;margin-bottom:30px">
    <thead>
      <tr style="background:#1A1208;color:white">
        <th style="padding:10px 12px;text-align:left;font-size:12px;font-weight:600">Date</th>
        <th style="padding:10px 12px;text-align:left;font-size:12px;font-weight:600">Description</th>
        <th style="padding:10px 12px;text-align:center;font-size:12px;font-weight:600">${colHeader}</th>
        <th style="padding:10px 12px;text-align:right;font-size:12px;font-weight:600">Montant</th>
      </tr>
    </thead>
    <tbody>
      ${tableRows}
    </tbody>
  </table>

  <table style="margin-left:auto;min-width:280px">
    <tr>
      <td style="padding:6px 12px;font-size:12px;color:#666">Sous-total / Subtotal</td>
      <td style="padding:6px 12px;font-size:12px;text-align:right">${fmt(subtotal)}</td>
    </tr>
    <tr>
      <td style="padding:6px 12px;font-size:12px;color:#666">TPS (5%)</td>
      <td style="padding:6px 12px;font-size:12px;text-align:right">${fmt(tps)}</td>
    </tr>
    <tr>
      <td style="padding:6px 12px;font-size:12px;color:#666">TVQ (9.975%)</td>
      <td style="padding:6px 12px;font-size:12px;text-align:right">${fmt(tvq)}</td>
    </tr>
    <tr style="border-top:2px solid #1A1208">
      <td style="padding:10px 12px;font-size:14px;font-weight:bold">TOTAL</td>
      <td style="padding:10px 12px;font-size:16px;font-weight:bold;text-align:right;color:#C0392B">${fmt(total)}</td>
    </tr>
  </table>

  <div style="margin-top:60px;padding-top:20px;border-top:1px solid #e0d9cc;text-align:center">
    <div style="font-size:14px;font-weight:bold;color:#8B6914;letter-spacing:2px">MERCI DE VOTRE CONFIANCE</div>
    <div style="font-size:11px;color:#999;margin-top:8px">Payable par virement électronique (EFT)</div>
  </div>

</div>
</body>
</html>`;
}
