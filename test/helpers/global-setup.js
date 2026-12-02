const { execFileSync } = require('child_process');
const path = require('path');
const { applyTestEnv } = require('./test-env');

const root = path.join(__dirname, '../..');

function runScript(script, args = []) {
  try {
    execFileSync('node', [path.join(root, 'scripts', script), ...args], {
      cwd: root,
      env: process.env,
      stdio: 'pipe',
    });
  } catch (err) {
    process.stderr.write(`${err.stdout}${err.stderr}`);
    throw new Error(`test database setup failed in scripts/${script}`, {
      cause: err,
    });
  }
}

module.exports = async () => {
  applyTestEnv();
  runScript('ensure-db.js');
  runScript('migrate.js', ['up']);
};
