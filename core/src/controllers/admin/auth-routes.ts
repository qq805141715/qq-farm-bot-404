import type { Application, Request, Response } from 'express';
import type { AdminContext } from './context';
export {};

const { version } = require('../../../package.json');
const { getRuntimeConfig } = require('../../config/config');
const { getSchedulerRegistrySnapshot } = require('../../services/scheduler');
const { createModuleLogger } = require('../../services/logger');
const userStore = require('../../models/user-store');
const { syncGuardCredentials } = require('../../services/guard-sync');

const {
    getClientIp,
    issueToken,
    createAuthRequired,
    adminRequired,
    getAccId,
    checkAccountAccess,
    invalidateToken,
    invalidateUserTokens,
    isUserBanned,
    isUserExpired,
    handleApiError,
} = require('./middleware');

const adminLogger = createModuleLogger('admin');

function mountAuthRoutes(app: Application, ctx: AdminContext): void {
    const authRequired = createAuthRequired(ctx);

    app.post('/api/login', (req: Request, res: Response) => {
        const username = String(req.body?.username || '').trim();
        const password = String(req.body?.password || '');
        const clientIp = getClientIp(req);
        const userAgent = req.headers['user-agent'] || 'unknown';

        if (!username || !password) {
            return res.status(401).json({ ok: false, error: '请输入用户名和密码' });
        }

        const user = userStore.validateUser(username, password, clientIp);
        if (user?.error) {
            const statusCode = user.error === 'rate_limit' ? 429 : user.error === 'locked' ? 423 : 401;
            adminLogger.warn('登录失败', { username, error: user.error, ip: clientIp });
            userStore.addLoginLog({
                event: 'login_failed',
                username,
                errorType: user.error,
                ip: clientIp,
                userAgent,
            });
            return res.status(statusCode).json({
                ok: false,
                error: user.message,
                errorType: user.error,
                remainingMs: user.remainingMs,
            });
        }

        if (!user) {
            return res.status(401).json({ ok: false, error: '用户名或密码错误' });
        }

        if (isUserBanned(user)) {
            adminLogger.warn('登录拒绝', { username, reason: 'banned' });
            userStore.addLoginLog({
                event: 'login_failed',
                username,
                errorType: 'banned',
                ip: clientIp,
                userAgent,
            });
            return res.status(403).json({ ok: false, error: '账号已被封禁，请联系管理员', errorType: 'banned' });
        }

        const expired = isUserExpired(user);
        const token = issueToken();
        ctx.tokens.add(token);
        ctx.tokenUserMap.set(token, user);

        adminLogger.info(expired ? '用户登录（已过期，仅可续费）' : '用户登录成功', {
            username,
            role: user.role,
            ip: clientIp,
        });
        userStore.addLoginLog({
            event: 'login_success',
            username,
            role: user.role,
            expired,
            ip: clientIp,
            userAgent,
        });

        return res.json({
            ok: true,
            data: {
                token,
                role: user.role,
                card: user.card,
                accountLimit: user.accountLimit || userStore.DEFAULT_ACCOUNT_LIMIT,
                user: { username: user.username },
                mustChangePassword: user.mustChangePassword === true,
                expired,
            },
        });
    });

    app.post('/api/register', (req: Request, res: Response) => {
        const username = String(req.body?.username || '').trim();
        const password = String(req.body?.password || '');
        const cardCode = String(req.body?.cardCode || '').trim();
        if (!username || !password || !cardCode) {
            return res.status(400).json({ ok: false, error: '请填写完整信息' });
        }
        const result = userStore.registerUser(username, password, cardCode);
        if (!result.ok) {
            return res.status(400).json(result);
        }
        userStore.addLoginLog({
            event: 'register',
            username,
            ip: getClientIp(req),
            userAgent: req.headers['user-agent'] || 'unknown',
        });
        return res.json({ ok: true, data: result.user });
    });

    // Public card preview (used by the renewal form before redeeming).
    app.get('/api/card/info/:code', (req: Request, res: Response) => {
        const code = String(req.params.code || '').trim().toUpperCase();
        const card = userStore.getAllCards().find((item: any) => String(item.code) === code);
        if (!card) {
            return res.status(404).json({ ok: false, error: '卡密不存在' });
        }
        if (!card.enabled) {
            return res.status(400).json({ ok: false, error: '卡密已被禁用' });
        }
        if (card.usedBy) {
            return res.status(400).json({ ok: false, error: '卡密已被使用' });
        }
        return res.json({
            ok: true,
            data: {
                type: card.type || 'time',
                days: card.days,
                description: card.description,
            },
        });
    });

    app.post('/api/user/renew', authRequired, (req: Request, res: Response) => {
        const currentUser = (req as any).currentUser;
        const username = String(currentUser?.username || '').trim();
        const cardCode = String(req.body?.cardCode || '').trim();
        if (!username) {
            return res.status(401).json({ ok: false, error: '未登录' });
        }
        if (!cardCode) {
            return res.status(400).json({ ok: false, error: '请提供卡密' });
        }
        const result = userStore.renewUser(username, cardCode);
        if (!result.ok) {
            return res.status(400).json(result);
        }
        const fresh = userStore.getUserAuthState(username);
        for (const [token, cached] of ctx.tokenUserMap.entries()) {
            if (String(cached?.username || '') === username) {
                ctx.tokenUserMap.set(token, fresh);
            }
        }
        userStore.addLoginLog({
            event: 'renew',
            username,
            cardType: result.cardType,
            accountLimit: result.accountLimit,
            ip: getClientIp(req),
            userAgent: req.headers['user-agent'] || 'unknown',
        });
        return res.json({
            ok: true,
            data: {
                card: result.card,
                accountLimit: result.accountLimit,
                cardType: result.cardType,
                expired: false,
            },
        });
    });

    app.post('/api/user/change-password', authRequired, (req: Request, res: Response) => {
        const currentUser = (req as any).currentUser;
        const username = String(currentUser?.username || '').trim();
        const oldPassword = String(req.body?.oldPassword || '');
        const newPassword = String(req.body?.newPassword || '');
        if (!username) {
            return res.status(401).json({ ok: false, error: '未登录' });
        }
        if (!oldPassword || !newPassword) {
            return res.status(400).json({ ok: false, error: '请提供原密码和新密码' });
        }
        const result = userStore.changePassword(username, oldPassword, newPassword);
        if (result.ok) {
            // Password change invalidates every session of this user.
            invalidateUserTokens(ctx, username);
            syncGuardCredentials(username, { newPassword });
        }
        return res.json(result);
    });

    app.get('/api/admin/login-logs', authRequired, adminRequired, (req: Request, res: Response) => {
        const limit = Math.min(Math.max(Number.parseInt(String(req.query.limit || '100'), 10) || 100, 1), 500);
        const offset = Math.max(Number.parseInt(String(req.query.offset || '0'), 10) || 0, 0);
        return res.json({ ok: true, data: userStore.getLoginLogs(limit, offset) });
    });

    app.delete('/api/admin/login-logs', authRequired, adminRequired, (req: Request, res: Response) => {
        const result = userStore.clearLoginLogs();
        adminLogger.info('登录日志已清空', { admin: (req as any).currentUser?.username });
        return res.json(result);
    });

    app.use('/api', (req: Request, res: Response, next: any) => {
        const publicPrefixes = ['/login', '/register', '/game-version', '/card/info'];
        if (publicPrefixes.some(prefix => req.path === prefix || req.path.startsWith(`${prefix}/`))) {
            return next();
        }
        return authRequired(req, res, next);
    });

    app.get('/api/ping', (_req: Request, res: Response) => {
        res.json({ ok: true, data: { ok: true, uptime: process.uptime(), version } });
    });

    app.get('/api/game-version', (_req: Request, res: Response) => {
        const { clientVersion, wxClientVersion } = getRuntimeConfig();
        res.json({ ok: true, clientVersion, wxClientVersion, botVersion: version });
    });

    app.get('/api/auth/validate', (_req: Request, res: Response) => {
        res.json({ ok: true, data: { valid: true } });
    });

    app.get('/api/scheduler', async (req: Request, res: Response) => {
        try {
            const currentUser = (req as any).currentUser;
            const id = getAccId(ctx, req);
            if (!id && currentUser?.role !== 'admin') {
                return res.status(400).json({ ok: false, error: '请指定账号' });
            }
            if (id && !checkAccountAccess(ctx, req as any, id)) {
                return res.status(403).json({ ok: false, error: '无权访问此账号' });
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

    app.post('/api/logout', (req: Request, res: Response) => {
        const token = (req as any).adminToken;
        if (token) invalidateToken(ctx, token);
        res.json({ ok: true });
    });

    app.get('/api/user/me', (req: Request, res: Response) => {
        const currentUser = (req as any).currentUser;
        if (!currentUser) {
            return res.status(401).json({ ok: false, error: 'Unauthorized' });
        }
        return res.json({
            ok: true,
            data: {
                username: currentUser.username,
                role: currentUser.role,
                card: currentUser.card || null,
                accountLimit: currentUser.accountLimit || userStore.DEFAULT_ACCOUNT_LIMIT,
                mustChangePassword: currentUser.mustChangePassword === true,
                expired: isUserExpired(currentUser),
            },
        });
    });
}

module.exports = { mountAuthRoutes };
