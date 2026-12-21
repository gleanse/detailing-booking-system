export const shorthands = undefined;

export const up = (pgm) => {
  pgm.addColumns(
    'users',
    {
      is_blocked: { type: 'boolean', notNull: true, default: false },
      blocked_reason: { type: 'text' },
      blocked_at: { type: 'timestamptz' },
      blocked_by: { type: 'uuid', references: 'users' },
    },
    { ifNotExists: true },
  );
};

export const down = (pgm) => {
  pgm.dropColumns(
    'users',
    ['is_blocked', 'blocked_reason', 'blocked_at', 'blocked_by'],
    { ifExists: true },
  );
};