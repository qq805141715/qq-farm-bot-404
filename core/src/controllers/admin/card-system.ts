import type { AdminContext } from './context';
export {};

/**
 * Card license (卡密) system integration for the post-TS-refactor upstream.
 *
 * The card system lived in the JS-era upstream history and was dropped by the
 * 2026-10 TS refactor. This module re-mounts it on top of the newer
 * AdminContext so card/user/auth features and every newer farm feature
 * (川蜀纪行 / 宠物旅行 / 口令兑换 / 密友 ...) coexist in one server.
 */

const { version } = require('../../../package.json');
const { getRuntimeConfig } = require('../../config/config');
const { getSchedulerRegistrySnapshot } = require('../../services/scheduler');
const { createModuleLogger } = require('../../services/logger');
const userStore = require('../../models/user-store');
const { storeCompat } = require('./card-store-compat');

const { createAdminSessionManager } = require('../admin-session-manager');
const { createAdminRouteHelpers } = require('../admin-route-helpers');
const { registerAdminAuthRoutes } = require('../admin-auth-routes');
const { registerAdminCardRoutes } = require('../admin-card-routes');
const { registerAdminUserRoutes } = require('../admin-user-routes');
const { registerAdminCurrentUserRoutes } = require('../admin-current-user-routes');
const { registerAdminLoginLogRoutes } = require('../admin-login-log-routes');
const { getAccId, handleApiError } = require('./middleware');

const adminLogger = createModuleLogger('admin');

const PUBLIC_API_PATHS = new Set([
    '/login',
    '/register',
    '/card-claim/status',
    '/card-claim/claim',
    '/game-version',
    '/public/renew',
    '/public/reset-password/verify',
    '/public/reset-password/confirm',
    '/logout',
    '/health',
    '/ping',
]);

function isPublicApiPath(path: string): boolean {
    return PUBLIC_API_PATHS.has(path)
        || path.startsWith('/card/info/')
        || path.startsWith('/public/capture-certificate/');
}

interface CardSystem {
    userStore: any;
    store: any;
    requireAdminToken: any;
    requireAdminRole: any;
    requireSuperAdminRole: any;
    requireDangerConfirmation: any;
    getSocketSession: (socket: any) => any;
    cleanupInvalidAdminSessions: () => void;
}

function setupCardSystem(app: any, ctx: AdminContext): CardSystem {
    const sessionManager = createAdminSessionManager({
        logger: adminLogger,
        getIo: () => ctx.io,
        resolveFreshUser: (username: string) => userStore.getUserAuthState(username),
        isUserBanned: (user: any) => userStore.isUserBannedState(user),
        isUserExpired: (user: any) => userStore.isUserExpiredState(user),
        onSessionCreated: (token: string, user: any) => {
            ctx.tokens.add(token);
            ctx.tokenUserMap.set(token, user);
        },
        onSessionUpdated: (token: string, user: any) => {
            ctx.tokens.add(token);
            ctx.tokenUserMap.set(token, user);
        },
        onSessionRemoved: (token: string) => {
            ctx.tokens.delete(token);
            ctx.tokenUserMap.delete(token);
        },
    });

    const {
        cleanupInvalidAdminSessions,
        createAdminSession,
        getSession: getAdminSession,
        hasToken: hasAdminToken,
        invalidateAdminSessionAndDisconnect,
        invalidateAdminSessions,
        requireAdminToken,
        updateAdminSessions,
    } = sessionManager;

    const getSocketSession = (socket: any): any => getAdminSession(socket.data.adminToken);

    const routeHelpers = createAdminRouteHelpers({
        store: storeCompat,
        userStore,
        logger: adminLogger,
        getProvider: () => ctx.provider,
    });
    const {
        checkAccountLimitInterval,
        getAdminUserMutationError,
        requireAdminRole,
        requireDangerConfirmation,
        requireSuperAdminRole,
        sendProviderError,
    } = routeHelpers;

    // Card-aware auth gate replaces the upstream single-admin gate.
    app.use('/api', (req: any, res: any, next: any) => {
        const path = req.path || '';
        if (isPublicApiPath(path)) return next();
        return requireAdminToken(req, res, next);
    });

    const cleanupTimer = setInterval(cleanupInvalidAdminSessions, 5 * 60 * 1000);
    cleanupTimer.unref?.();
    const accountLimitTimer = setInterval(checkAccountLimitInterval, 60 * 1000);
    accountLimitTimer.unref?.();

    // Card auth (login / register / renew / reset-password / change-password)
    registerAdminAuthRoutes({
        app,
        logger: adminLogger,
        userStore,
        requireAdminToken,
        createAdminSession,
        updateAdminSessions,
        invalidateAdminSessions,
    });

    // Endpoints the newer frontend expects from the old auth module.
    app.get('/api/ping', (_req: any, res: any) => {
        res.json({ ok: true, data: { ok: true, uptime: process.uptime(), version } });
    });
    app.get('/api/game-version', (_req: any, res: any) => {
        const { clientVersion, wxClientVersion } = getRuntimeConfig();
        res.json({ ok: true, clientVersion, wxClientVersion, botVersion: version });
    });
    app.get('/api/auth/validate', (_req: any, res: any) => {
        res.json({ ok: true, data: { valid: true } });
    });
    app.get('/api/scheduler', async (req: any, res: any) => {
        try {
            const id = getAccId(ctx, req);
            if (!id) {
                return res.status(400).json({ ok: false, error: '请指定账号' });
            }
            if (ctx.provider && typeof ctx.provider.getSchedulerStatus === 'function') {
                const data = await ctx.provider.getSchedulerStatus(id);
                return res.json({ ok: true, data });
            }
            return res.json({
                ok: true,
                data: {
                    runtime: getSchedulerRegistrySnapshot(),
                    worker: null,
                    workerError: 'DataProvider does not support scheduler status',
                },
            });
        } catch (e: any) {
            return handleApiError(res, e);
        }
    });
    app.post('/api/logout', (req: any, res: any) => {
        const token = String(req.headers?.['x-admin-token'] || '');
        if (token && hasAdminToken(token)) {
            invalidateAdminSessionAndDisconnect(token);
        }
        res.json({ ok: true });
    });

    // Card management + user management + login logs.
    registerAdminCardRoutes({
        app,
        requireAdminToken,
        requireAdminRole,
        requireDangerConfirmation,
        userStore,
        adminLogger,
    });
    registerAdminUserRoutes({
        app,
        requireAdminToken,
        requireAdminRole,
        requireSuperAdminRole,
        requireDangerConfirmation,
        getAdminUserMutationError,
        userStore,
        adminLogger,
        invalidateAdminSessions,
        updateAdminSessions,
        store: storeCompat,
        getProvider: () => ctx.provider,
    });
    registerAdminCurrentUserRoutes({
        app,
        requireAdminToken,
        requireAdminRole,
        userStore,
        store: storeCompat,
    });
    registerAdminLoginLogRoutes({
        app,
        userStore,
        logger: adminLogger,
        requireAdminToken,
        requireAdminRole,
        requireDangerConfirmation,
    });

    return {
        userStore,
        store: storeCompat,
        requireAdminToken,
        requireAdminRole,
        requireSuperAdminRole,
        requireDangerConfirmation,
        getSocketSession,
        cleanupInvalidAdminSessions,
    };
}

module.exports = { setupCardSystem, PUBLIC_API_PATHS, isPublicApiPath };
