const fakeRes = () => {
  const res = { code: 200, body: null };
  res.status = (code) => {
    res.code = code;
    return res;
  };
  res.json = (body) => {
    res.body = body;
    return res;
  };
  res.sendStatus = (code) => {
    res.code = code;
    return res;
  };
  return res;
};

module.exports = { fakeRes };
