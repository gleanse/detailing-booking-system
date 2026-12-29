const toText = (value, max, min = 1) => {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text.length >= min && text.length <= max ? text : null;
};

// buong value dapat number (hindi puwede ang "500abc"), mas mataas sa 0
const toMoney = (value) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 && n <= 1000000 ? n : null;
};

const toInt = (value, min, max) => {
  if (value === '' || value === null || typeof value === 'boolean') return null;
  const n = Number(value);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
};

// totoong petsa sa format na YYYY-MM-DD
const isDate = (value) => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(value);
};

const isEmail = (value) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);

module.exports = { toText, toMoney, toInt, isDate, isEmail };
