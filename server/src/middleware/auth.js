const jwt = require('jsonwebtoken');
const { cache } = require('../config/redis');

// Cache decoded JWT payload for 5 minutes so we don't re-verify on every request
const auth = async (req, res, next) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ message: 'No token provided' });

  try {
    // Check Redis first
    const cacheKey = `session:${token.slice(-16)}`; // last 16 chars as key (tokens are long)
    const cached = await cache.get(cacheKey);
    if (cached) {
      req.user = cached;
      return next();
    }

    // Verify JWT and cache the payload
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    req.user = payload;
    await cache.set(cacheKey, payload, 300); // cache 5 minutes
    next();
  } catch {
    res.status(401).json({ message: 'Invalid or expired token' });
  }
};

const adminAuth = (req, res, next) => {
  auth(req, res, () => {
    if (req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Admin access required' });
    }
    next();
  });
};

// A scoped staff account (role 'viewer' or 'editor', e.g. Shinchuo) is limited to the
// admin section(s) named by its access_scope — 'parts', 'purchases', or both
// ('parts_purchases'). 'viewer' can only read there; 'editor' can also write.
const STAFF_ROLES = ['viewer', 'editor'];
const hasScope = (user, resource) => user.access_scope === resource || user.access_scope === 'parts_purchases';
// For route bodies that branch on "is this an admin-level lookup" rather than gating
// the whole route (e.g. GET /purchases/:id, open to a scoped staff account too).
const canAccess = (user, resource) => user.role === 'admin' || (STAFF_ROLES.includes(user.role) && hasScope(user, resource));

// Any staff account, for things that aren't scoped to one resource (the dashboard,
// the Users list used to populate filter dropdowns).
const staffAuth = (req, res, next) => {
  auth(req, res, () => {
    if (req.user.role !== 'admin' && !STAFF_ROLES.includes(req.user.role)) {
      return res.status(403).json({ message: 'Access required' });
    }
    next();
  });
};

// Read access to one scoped resource — admin always passes; a staff account only if
// its access_scope covers that resource.
const scopedRead = (resource) => (req, res, next) => {
  auth(req, res, () => {
    if (req.user.role === 'admin') return next();
    if (STAFF_ROLES.includes(req.user.role) && hasScope(req.user, resource)) return next();
    res.status(403).json({ message: 'Access required' });
  });
};

// Write access to one scoped resource — admin always passes; only 'editor' (not
// 'viewer') with matching access_scope.
const scopedWrite = (resource) => (req, res, next) => {
  auth(req, res, () => {
    if (req.user.role === 'admin') return next();
    if (req.user.role === 'editor' && hasScope(req.user, resource)) return next();
    res.status(403).json({ message: 'Write access required' });
  });
};

module.exports = { auth, adminAuth, staffAuth, scopedRead, scopedWrite, canAccess };
