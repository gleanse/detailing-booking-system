export const shorthands = undefined;

export const up = (pgm) => {
  pgm.addColumns(
    'bookings',
    { reminder_sent_at: { type: 'timestamptz' } },
    { ifNotExists: true },
  );
};

export const down = (pgm) => {
  pgm.dropColumns('bookings', ['reminder_sent_at'], { ifExists: true });
};