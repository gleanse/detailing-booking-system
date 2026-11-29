export const shorthands = undefined;

export const up = (pgm) => {
  pgm.renameColumn('payments', 'invoice_url', 'checkout_url');
};

export const down = (pgm) => {
  pgm.renameColumn('payments', 'checkout_url', 'invoice_url');
};
