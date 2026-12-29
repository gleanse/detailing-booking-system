const redis = require('../../../config/redis');
const { sendServerError } = require('../../../shared/utils/http-error');
const { toText, isEmail } = require('../../../shared/utils/validate');
const express = require('express');
const bcrypt = require('bcrypt');
const router = express.Router();
const pool = require('../../../config/database');
const { logAudit } = require('../../../shared/utils/audit');
const {
  checkLoginBlock,
  recordFailedAttempt,
  clearLoginAttempts,
} = require('../../../shared/utils/rateLimiter');

// POST /api/admin/accounts
router.post('/accounts', async (req, res) => {
  try {
    const { name, email, role, password } = req.body;

    if (!name || !email || !role || !password) {
      return res
        .status(400)
        .json({ success: false, message: 'All fields are required' });
    }

    if (!['admin', 'staff'].includes(role)) {
      return res.status(400).json({ success: false, message: 'Invalid role' });
    }

    if (typeof password !== 'string' || password.length < 8) {
      return res.status(400).json({
        success: false,
        message: 'Password must be at least 8 characters',
      });
    }

    const cleanName = toText(name, 255, 2);
    if (cleanName === null) {
      return res.status(400).json({ success: false, message: 'Name must be 2 to 255 characters' });
    }

    const normalizedEmail = String(email).trim().toLowerCase();
    if (normalizedEmail.length > 255 || !isEmail(normalizedEmail)) {
      return res.status(400).json({ success: false, message: 'Enter a valid email address' });
    }

    const existing = await pool.query('SELECT id FROM users WHERE email = $1', [
      normalizedEmail,
    ]);
    if (existing.rows.length > 0) {
      return res
        .status(400)
        .json({ success: false, message: 'Email already in use' });
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    const result = await pool.query(
      `INSERT INTO users (name, email, password, role)
       VALUES ($1, $2, $3, $4)
       RETURNING id, name, email, role`,
      [cleanName, normalizedEmail, hashedPassword, role]
    );

    await logAudit(req, 'Created account', 'users', result.rows[0].id,
      `Account "${result.rows[0].name}" (${result.rows[0].role})`);

    res.json({
      success: true,
      message: 'Account created successfully',
      user: result.rows[0],
    });
  } catch (err) {
    console.error('Create account error:', err);
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

// GET /api/admin/accounts
router.get('/accounts', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id,name,email,role,created_at FROM users WHERE role IN ('admin','staff') ORDER BY created_at DESC`
    );
    const keys = result.rows.map((u) => `online:${u.id}`);
    const flags = keys.length ? await redis.mget(keys) : [];
    const data = result.rows.map((u, i) => ({ ...u, is_online: Boolean(flags[i]) }));
    res.json({ success: true, data });
  } catch (err) {
    return sendServerError(res, err);
  }
});


// PUT /api/admin/accounts/:id
router.put('/accounts/:id', async (req, res) => {
  try {
    if (req.session?.user?.role !== 'admin') {
      return res.status(403).json({ success: false, message: 'Only admins can edit accounts.' });
    }

    const { id } = req.params;
    const { name, email, role, password } = req.body;

    const cleanName = (name || '').trim();
    const normalizedEmail = (email || '').trim().toLowerCase();

    if (!cleanName || !normalizedEmail || !role) {
      return res.status(400).json({ success: false, message: 'Name, email, and role are required' });
    }
    if (cleanName.length < 2 || cleanName.length > 255) {
      return res.status(400).json({ success: false, message: 'Name must be 2 to 255 characters' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
      return res.status(400).json({ success: false, message: 'Enter a valid email address' });
    }
    if (!['admin', 'staff'].includes(role)) {
      return res.status(400).json({ success: false, message: 'Invalid role' });
    }
    if (password && password.length < 8) {
      return res.status(400).json({ success: false, message: 'Password must be at least 8 characters' });
    }

    const existing = await pool.query(
      `SELECT id, name, email, role FROM users WHERE id = $1 AND role IN ('admin','staff')`,
      [id]
    );
    if (!existing.rows.length) {
      return res.status(404).json({ success: false, message: 'Account not found' });
    }
    const old = existing.rows[0];

    // Bawal baguhin ang sariling role (para hindi ma-lock out ang admin)
    if (req.session.user.id === id && role !== old.role) {
      return res.status(400).json({ success: false, message: 'You cannot change your own role.' });
    }

    // Email dapat unique
    const dup = await pool.query(
      'SELECT id FROM users WHERE email = $1 AND id <> $2',
      [normalizedEmail, id]
    );
    if (dup.rows.length) {
      return res.status(400).json({ success: false, message: 'Email already in use' });
    }

    let result;
    if (password) {
      const hashed = await bcrypt.hash(password, 10);
      result = await pool.query(
        `UPDATE users SET name = $1, email = $2, role = $3, password = $4
         WHERE id = $5 RETURNING id, name, email, role`,
        [cleanName, normalizedEmail, role, hashed, id]
      );
    } else {
      result = await pool.query(
        `UPDATE users SET name = $1, email = $2, role = $3
         WHERE id = $4 RETURNING id, name, email, role`,
        [cleanName, normalizedEmail, role, id]
      );
    }

    // Audit log: ilista kung ano ang nabago (walang password na ilalagay)
    const changes = [];
    if (old.name !== cleanName)            changes.push(`name: "${old.name}" → "${cleanName}"`);
    if (old.email !== normalizedEmail)     changes.push(`email: ${old.email} → ${normalizedEmail}`);
    if (old.role !== role)                 changes.push(`role: ${old.role} → ${role}`);
    if (password)                          changes.push('password reset');

    await pool.query(
      `INSERT INTO audit_logs (user_id, action, target_table, target_id, details)
       VALUES ($1, 'Updated account', 'users', $2, $3)`,
      [
        req.session.user.id,
        id,
        `Account "${old.name}": ${changes.length ? changes.join(', ') : 'no changes'}`,
      ]
    );

    res.json({ success: true, message: 'Account updated successfully', user: result.rows[0] });
  } catch (err) {
    console.error('Update account error:', err);
    if (err.code === '23505') {
      return res.status(400).json({ success: false, message: 'Email already in use' });
    }
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

router.delete('/accounts/:id', async (req, res) => {
  const { id } = req.params;
  if (req.session?.user?.role !== 'admin') {
    return res.status(403).json({ success: false, message: 'Only admins can remove accounts.' });
  }
  if (req.session.user.id === id) {
    return res.status(400).json({ success: false, message: 'You cannot remove your own account.' });
  }

  // hingin ulit ang password ng admin bago magbura
  // 403 (hindi 401) ang sagot sa mali, kasi nire-redirect ng admin page sa login ang 401
  try {
    const { password } = req.body || {};
    if (typeof password !== 'string' || !password) {
      return res.status(400).json({ success: false, message: 'Enter your password.' });
    }

    const limitKey = `delete_account:${req.session.user.id}`;
    if ((await checkLoginBlock(limitKey)).blocked) {
      return res.status(429).json({ success: false, message: 'Too many wrong passwords. Try again later.' });
    }

    const me = await pool.query('SELECT password FROM users WHERE id = $1', [req.session.user.id]);
    if (!me.rows[0] || !(await bcrypt.compare(password, me.rows[0].password))) {
      await recordFailedAttempt(limitKey);
      return res.status(403).json({ success: false, message: 'Incorrect password.' });
    }
    await clearLoginAttempts(limitKey);
  } catch (err) {
    console.error('Delete account password check:', err);
    return sendServerError(res, err);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const found = await client.query(
      `SELECT name FROM users WHERE id = $1 AND role IN ('admin','staff') FOR UPDATE`,
      [id]
    );
    if (!found.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: 'Account not found.' });
    }
    const { name } = found.rows[0];

    // tanggalin muna ang link sa history; itinatabi ang pangalan sa audit details
    await client.query(
      `UPDATE audit_logs
          SET details = CONCAT(details, ' [by ', $2::text, ']'), user_id = NULL
        WHERE user_id = $1`,
      [id, name]
    );
    await client.query('UPDATE bookings SET updated_by = NULL WHERE updated_by = $1', [id]);
    await client.query('UPDATE booking_status_logs SET changed_by = NULL WHERE changed_by = $1', [id]);
    await client.query('UPDATE payments SET refunded_by = NULL WHERE refunded_by = $1', [id]);
    await client.query('UPDATE users SET blocked_by = NULL WHERE blocked_by = $1', [id]);
    await client.query('DELETE FROM users WHERE id = $1', [id]);

    await client.query(
      `INSERT INTO audit_logs (user_id, action, target_table, target_id, details)
       VALUES ($1, 'Deleted staff account', 'users', $2, $3)`,
      [req.session.user.id, id, `Account "${name}" deleted`]
    );
    await client.query('COMMIT');
    res.json({ success: true, message: 'Account removed.' });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('DELETE /accounts/:id error:', err);
    return sendServerError(res, err);
  } finally {
    client.release();
  }
});

module.exports = router;
