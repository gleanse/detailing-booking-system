export const shorthands = undefined;

export const up = (pgm) => {
  pgm.addColumns(
    'payments',
    {
      payment_method: {
        type: 'varchar(20)',
        notNull: true,
        default: 'invoice',
      },
      xendit_payment_request_id: { type: 'varchar(255)' },
    },
    { ifNotExists: true },
  );
};

export const down = (pgm) => {
  pgm.dropColumns('payments', ['payment_method', 'xendit_payment_request_id'], {
    ifExists: true,
  });
};
