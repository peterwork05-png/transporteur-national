// UAP Inc. (NAPA Canada) stores we supply a dedicated driver to.
// Each store is its own client (and its own client_group, so invoice emails
// only go to that store's contacts). Billed hourly: hours × $24.
//
// autoInvoice: create a "pending" invoice every Friday for that week (Mon–Fri).
// startDate:   first day worked — no auto-invoice for weeks ending before it.
export const UAP_STORES = {
  uap: {
    label: 'UAP St-Sauveur',
    route: 'UAP St-Sauveur',          // invoices.route (max 20 chars)
    billName: 'UAP INC. (NAPA CANADA)',
    billAddress: '390 rue Principale\nSaint-Sauveur, Québec J0R 1R0',
    autoInvoice: true,
  },
  uap_446: {
    label: 'NAPA Sainte-Adèle #446',
    route: 'UAP Ste-Adèle #446',
    billName: 'UAP INC. (NAPA CANADA) — NAPA SAINTE-ADÈLE #446',
    billAddress: '1327 Bd de Sainte-Adèle\nSainte-Adèle, QC J8B 2N6\n(450) 229-9525',
    autoInvoice: true,
  },
  uap_455: {
    label: 'NAPA Sainte-Agathe #455',
    route: 'UAP Ste-Agathe #455',
    billName: 'UAP INC. (NAPA CANADA) — NAPA SAINTE-AGATHE #455',
    billAddress: '1250 Rue Principale E\nSainte-Agathe-des-Monts, QC J8C 1L9\n(819) 326-7511',
    autoInvoice: true,
    startDate: '2026-11-23',
  },
};

export const isUapClient = (id) => Object.prototype.hasOwnProperty.call(UAP_STORES, id || '');
