const redisModule = {
  get: async () => null,
  ttl: async () => 0,
  incr: async () => 1,
  expire: async () => 1,
  set: async () => 'OK',
  del: async () => 1,
};

module.exports = { redisModule };
