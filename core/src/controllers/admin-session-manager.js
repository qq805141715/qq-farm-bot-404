const crypto = require('node:crypto');
const fs = require('node:fs');
const { getDataFile } = require('../config/runtime-paths');
const { writeJsonFileAtomic } = require('../services/json-db');

const SESSIONS_FILE = getDataFile('admin-sessions.json');
// 多用户场景下会话数量远大于单管理员时代，保留较大上限，超出按先进先出淘汰最旧的。
const MAX_SESSIONS = 500;

const EXPIRED_ALLOWED_PATHS = [
  '/user/me',
  '/user/renew',
  '/user/change-password',
  '/logout',
  '/ping',
  '/game-version',
  '/card/info',
];

function isPathAllowedWhenExpired(pathname) {
  const raw = String(pathname || '').trim();
  const path = raw.startsWith('/api/') ? raw.slice(4) : raw;
  return EXPIRED_ALLOWED_PATHS.some(prefix => path === prefix || path.startsWith(`${prefix}/`));
}

function createAdminSessionManager({
  logger,
  getIo,
  resolveFreshUser = null,
  isUserBanned = (user) => !!(user && user.role !== 'admin' && user.role !== 'super_admin' && user.card && user.card.enabled === false),
  isUserExpired = (user) => !!(user && user.role !== 'admin' && user.role !== 'super_admin' && (!user.card || (user.card.expiresAt !== null && user.card.expiresAt !== undefined && Number(user.card.expiresAt) < Date.now()))),
  onSessionCreated = () => {},
  onSessionUpdated = () => {},
  onSessionRemoved = () => {},
}) {
  const adminTokens = new Set();
  const adminSessions = new Map();

  // ── 会话持久化（重启不掉线，FIFO 淘汰）──
  function persistSessions() {
    try {
      const list = [...adminSessions.entries()]
        .map(([token, user]) => ({ token, user }))
        .slice(-MAX_SESSIONS);
      writeJsonFileAtomic(SESSIONS_FILE, list);
    } catch (err) {
      logger.warn('会话持久化写入失败', { error: err.message });
    }
  }

  try {
    const raw = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
    for (const item of (Array.isArray(raw) ? raw : []).slice(-MAX_SESSIONS)) {
      if (item && typeof item.token === 'string' && item.token.length >= 16 && item.user && typeof item.user === 'object') {
        adminTokens.add(item.token);
        adminSessions.set(item.token, item.user);
        onSessionCreated(item.token, item.user);
      }
    }
    if (adminSessions.size > 0) {
      logger.info(`已恢复 ${adminSessions.size} 个持久化会话`);
    }
  } catch { }

  function generateAdminToken() {
    return crypto.randomBytes(24).toString('hex');
  }

  function sendUnauthorized(res) {
    return res.status(401).json({
      ok: false,
      error: 'Unauthorized',
    });
  }

  function logAdminSessionRejected(reason, username) {
    logger.warn('admin session rejected', {
      reason,
      username,
    });
  }

  function logAdminSessionEvent(event, reason, username) {
    logger.info(event, {
      reason,
      username,
    });
  }

  function disconnectAdminTokenSockets(token) {
    const io = typeof getIo === 'function' ? getIo() : null;
    if (!io) return;
    for (const socket of io.sockets.sockets.values()) {
      String(socket.data.adminToken || '') === String(token)
        && socket.disconnect(true);
    }
  }

  function invalidateAdminSession(token) {
    const existed = adminTokens.delete(token) || adminSessions.has(token);
    adminSessions.delete(token);
    if (existed) onSessionRemoved(token);
    persistSessions();
  }

  function invalidateAdminSessionAndDisconnect(token) {
    invalidateAdminSession(token);
    disconnectAdminTokenSockets(token);
  }

  function createAdminSession(user) {
    const token = generateAdminToken();
    // FIFO：超过上限先淘汰最旧的会话
    while (adminSessions.size >= MAX_SESSIONS) {
      const oldest = adminSessions.keys().next().value;
      if (oldest === undefined) break;
      invalidateAdminSessionAndDisconnect(oldest);
    }
    adminTokens.add(token);
    adminSessions.set(token, user);
    onSessionCreated(token, user);
    persistSessions();
    return token;
  }

  function invalidateAdminSessions(predicate) {
    for (const [token, session] of [...adminSessions.entries()]) {
      if (predicate(session, token))
        invalidateAdminSessionAndDisconnect(token);
    }
  }

  function updateAdminSessions(predicate, updateSession) {
    let changed = false;
    for (const [token, session] of [...adminSessions.entries()]) {
      if (predicate(session, token)) {
        updateSession(session, token);
        adminSessions.set(token, session);
        onSessionUpdated(token, session);
        changed = true;
      }
    }
    if (changed) persistSessions();
  }

  function isSessionBanned(session) {
    return !!session && session.role !== 'admin' && session.role !== 'super_admin' && isUserBanned(session);
  }

  function isSessionExpired(session) {
    return !!session && session.role !== 'admin' && session.role !== 'super_admin' && isUserExpired(session);
  }

  function requireAdminToken(req, res, next) {
    const token = String(req.headers['x-admin-token'] || '');
    if (!token || !adminTokens.has(token))
      return sendUnauthorized(res);

    let currentUser = adminSessions.get(token);
    if (!currentUser)
      return sendUnauthorized(res);

    if (typeof resolveFreshUser === 'function') {
      const fresh = resolveFreshUser(currentUser.username);
      if (!fresh) {
        logAdminSessionRejected('user_missing', currentUser.username);
        invalidateAdminSessionAndDisconnect(token);
        return sendUnauthorized(res);
      }
      const changed = JSON.stringify(fresh) !== JSON.stringify(currentUser);
      if (changed) {
        currentUser = fresh;
        adminSessions.set(token, currentUser);
        onSessionUpdated(token, currentUser);
        persistSessions();
      }
    }

    if (currentUser.role !== 'admin' && currentUser.role !== 'super_admin') {
      if (isUserBanned(currentUser)) {
        logAdminSessionRejected('banned', currentUser.username);
        invalidateAdminSessionAndDisconnect(token);
        return res.status(403).json({
          ok: false,
          error: '账号已被封禁，请联系管理员',
          errorType: 'banned',
        });
      }
      if (isUserExpired(currentUser) && !isPathAllowedWhenExpired(req.path || req.url)) {
        logAdminSessionRejected('expired', currentUser.username);
        return res.status(403).json({
          ok: false,
          error: '账号已过期，请续费后继续使用',
          errorType: 'expired',
        });
      }
    }

    req.adminToken = token;
    req.currentUser = currentUser;
    next();
  }

  function cleanupInvalidAdminSessions() {
    for (const [token, session] of [...adminSessions.entries()]) {
      let current = session;
      if (typeof resolveFreshUser === 'function') {
        const fresh = resolveFreshUser(session.username);
        if (!fresh) {
          logAdminSessionEvent('admin session force logout', 'user_missing', session.username);
          invalidateAdminSessionAndDisconnect(token);
          continue;
        }
        if (JSON.stringify(fresh) !== JSON.stringify(session)) {
          current = fresh;
          adminSessions.set(token, current);
          onSessionUpdated(token, current);
        }
      }
      if (current.role === 'admin' || current.role === 'super_admin')
        continue;
      if (isUserBanned(current)) {
        logAdminSessionEvent('admin session force logout', 'banned', current.username);
        invalidateAdminSessionAndDisconnect(token);
        continue;
      }
      // 过期会话保留，允许用户在登录状态下续费；过期访问会被 requireAdminToken 限制在续费/个人接口。
    }
  }

  function hasToken(token) {
    return adminTokens.has(token);
  }

  function getSession(token) {
    return adminSessions.get(token) || null;
  }

  return {
    cleanupInvalidAdminSessions,
    createAdminSession,
    getSession,
    hasToken,
    invalidateAdminSession,
    invalidateAdminSessionAndDisconnect,
    invalidateAdminSessions,
    requireAdminToken,
    updateAdminSessions,
    EXPIRED_ALLOWED_PATHS,
    isPathAllowedWhenExpired,
  };
}

module.exports = {
  createAdminSessionManager,
  EXPIRED_ALLOWED_PATHS,
  isPathAllowedWhenExpired,
};
