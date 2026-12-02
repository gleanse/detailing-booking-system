const TEST_DB_NAME = 'detailing_booking_test';

function applyTestEnv() {
  process.env.DOTENV_CONFIG_QUIET = 'true';
  require('dotenv').config();

  const host = process.env.DB_HOST || '';
  const isLocal =
    ['localhost', '127.0.0.1'].includes(host) || host.startsWith('/');
  if (!isLocal) {
    throw new Error(
      `refusing to run tests, DB_HOST must be local, got "${host}"`,
    );
  }

  process.env.DB_NAME = TEST_DB_NAME;
  // empty string instead of delete, so the dotenv call in src/config/database.js cannot restore it from .env
  process.env.DATABASE_URL = '';
  process.env.DB_SSL = '';
}

module.exports = { applyTestEnv, TEST_DB_NAME };
