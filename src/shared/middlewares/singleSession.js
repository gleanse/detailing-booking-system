const pool = require('../../config/database');
const redis = require('../../config/redis');

module.exports = async function singleSession(req, res, next) {
  const u = req.session?.user;
  if (!u) return next();

  try {
    const r = await pool.query(
      'SELECT active_session_id, role FROM users WHERE id = $1',
      [u.id],
    );

    // logout din kung pinalitan ang role, para hindi magamit ang luma sa session
    if (
      !r.rows[0] ||
      r.rows[0].active_session_id !== req.sessionID ||
      r.rows[0].role !== u.role
    ) {
      return req.session.destroy(() => {
        // page sa browser: balik sa login; API: 401
        if (
          !req.originalUrl.startsWith('/api') &&
          req.accepts(['json', 'html']) === 'html'
        ) {
          return res.redirect('/auth/login');
        }
        res.status(401).json({ success: false, message: 'Session ended.' });
      });
    }
    redis.set(`online:${u.id}`, '1', 'EX', 90).catch(() => {});

    next();
  } catch (e) {
    next(e);
  }
};