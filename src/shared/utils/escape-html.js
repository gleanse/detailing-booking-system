const CHARS = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

module.exports = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => CHARS[c]);
