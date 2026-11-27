const jwt = require('jsonwebtoken');
const prisma = require('../config/database');
const cache = require('../config/cache');

// While a one-time password is active, only these endpoints are usable
const MUST_CHANGE_ALLOWED = ['/api/auth/me', '/api/auth/change-password', '/api/auth/logout', '/api/notifications'];

// Every API call needs the user's sign-in state. It is cached briefly so a page that makes several calls
// (or a video player saving progress) costs one database round trip, not one per call. Any write to the
// user row clears the entry at once (config/database), so deactivation, password changes and a new
// device sign-in still take effect immediately; the TTL only bounds how long a missed invalidation could last.
const AUTH_CACHE_TTL_SECONDS = 20;

const loadAuthUser = async (userId) => {
  const cached = await cache.wrap(`${cache.AUTH_USER_PREFIX}${userId}`, AUTH_CACHE_TTL_SECONDS, async () => {
    const row = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        role: true,
        isActive: true,
        avatar: true,
        mustChangePassword: true,
        passwordChangedAt: true,
        activeSessionId: true,
      },
    });
    // Cache "not found" too (as false) so a deleted user's token cannot force a query per request
    return row || false;
  });
  if (!cached) return null;
  // Values come back from JSON when Redis is used: restore the date
  return { ...cached, passwordChangedAt: cached.passwordChangedAt ? new Date(cached.passwordChangedAt) : null };
};

const authenticate = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ success: false, message: 'Access denied. No token provided.' });
    }

    const token = authHeader.substring(7);
    const decoded = jwt.verify(token, process.env.JWT_SECRET);

    const user = await loadAuthUser(decoded.userId);

    if (!user) {
      return res.status(401).json({ success: false, message: 'Invalid token. User not found.' });
    }

    if (!user.isActive) {
      return res.status(403).json({ success: false, message: 'Account is deactivated. Contact support.' });
    }

    // Tokens issued before the last password change are dead (password reset / change signs out everywhere)
    if (user.passwordChangedAt && decoded.iat * 1000 < user.passwordChangedAt.getTime() - 1000) {
      return res.status(401).json({ success: false, code: 'SESSION_EXPIRED', message: 'Session expired. Please login again.' });
    }

    // Learners are signed in on one device at a time; a newer login ends this session
    if (user.role === 'STUDENT' && user.activeSessionId && decoded.sid !== user.activeSessionId) {
      return res.status(401).json({ success: false, code: 'SESSION_REPLACED', message: 'You signed in on another device, so this session was ended.' });
    }

    const path = req.originalUrl.split('?')[0];
    if (user.mustChangePassword && !MUST_CHANGE_ALLOWED.includes(path)) {
      return res.status(403).json({
        success: false,
        code: 'MUST_CHANGE_PASSWORD',
        message: 'Please set a new password before continuing.',
      });
    }

    const { passwordChangedAt, activeSessionId, ...safeUser } = user;
    req.user = safeUser;
    req.sessionId = decoded.sid;
    next();
  } catch (error) {
    if (error.name === 'TokenExpiredError') {
      return res.status(401).json({ success: false, message: 'Token expired. Please login again.' });
    }
    if (error.name === 'JsonWebTokenError') {
      return res.status(401).json({ success: false, message: 'Invalid token.' });
    }
    console.error('Auth middleware error:', error);
    return res.status(500).json({ success: false, message: 'Authentication error.' });
  }
};

const authorize = (...roles) => {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ success: false, message: 'Not authenticated.' });
    }
    if (!roles.includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        message: 'Access denied. Insufficient permissions.',
      });
    }
    next();
  };
};

const optionalAuth = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      req.user = null;
      return next();
    }
    const token = authHeader.substring(7);
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    const user = await loadAuthUser(decoded.userId);
    req.user = user && user.isActive
      ? { id: user.id, email: user.email, firstName: user.firstName, lastName: user.lastName, role: user.role, isActive: user.isActive }
      : null;
  } catch {
    req.user = null;
  }
  next();
};

module.exports = { authenticate, authorize, optionalAuth };
