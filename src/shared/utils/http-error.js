// Naglo-log ng totoong error sa server, pero generic lang ang ipinapadala sa client.
function sendServerError(res, err, fallback = 'Something went wrong. Please try again.') {
  // 22P02 = invalid uuid/input format ng Postgres
  if (err && err.code === '22P02') {
    return res.status(400).json({ success: false, message: 'Invalid request.' });
  }
  const isDbError = err && (err.code || err.severity);
  const isSdkError = err && (err.status || err.errorCode);
  const message = isDbError || isSdkError ? fallback : (err && err.message) || fallback;
  return res.status(500).json({ success: false, message });
}

module.exports = { sendServerError };