// every strike goes through incr, so counting incr calls per ip counts strikes
const incrKeys = [];

const redisModule = {
  get: async (key) => String(incrKeys.filter((k) => k === key).length),
  ttl: async () => 0,
  incr: async (key) => {
    incrKeys.push(key);
    return 1;
  },
  expire: async () => 1,
  set: async () => 'OK',
  del: async () => 1,
};

const strikesFor = (ip) =>
  incrKeys.filter((key) => key === `abuse:ip:${ip}`).length;

module.exports = { redisModule, strikesFor };
