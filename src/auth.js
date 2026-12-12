// STUB: trusts an X-User-Id header. Replace with your JWT middleware
// (verify token -> set req.userId). Never ship this as-is.
module.exports = function auth(req, res, next) {
  const id = req.get('x-user-id');
  if (!id || !/^\d{1,18}$/.test(id)) {
    return res.status(401).json({ error: 'missing or invalid X-User-Id' });
  }
  req.userId = id;
  next();
};
