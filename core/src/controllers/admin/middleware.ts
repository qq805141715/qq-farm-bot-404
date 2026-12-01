import type { NextFunction, Request, Response } from 'express';
import type { AdminContext } from './context';
export {};

const crypto = require('node:crypto');
const store = require('../../models/store');
const userStore = require('../../models/user-store');
const { normalizeAccountRef, resolveAccountId } = require('../../services/account-resolver');

interface AuthenticatedRequest extends Request {
    adminToken?: string;
    currentUser?: any;
}

function getClientIp(req: Request): string {
    const cfIp = req.headers['cf-connecting-ip'];
    if (cfIp) return String(cfIp).trim();
    const realIp = req.headers['x-real-ip'];
    if (realIp) return String(realIp).trim();
    const forwarded = req.headers['x-forwarded-for'];
    if (forwarded) {
        const first = String(forwarded).split(',').map(item => item.trim()).find(Boolean);
        if (first) return first;
    }
    const address = req.ip || (req as any).connection?.remoteAddress || req.socket?.remoteAddress;
    return String(address || 'unknown').replace(/^::ffff:/, '');
}

const issueToken = (): string => crypto.randomBytes(24).toString('hex');

function isUserBanned(user: any): boolean {
    return !!(user && user.role !== 'admin' && user.card && user.card.enabled === false);
}

function isUserExpired(user: any): boolean {
    if (!user || user.role === 'admin') return false;
    if (!user.card) return true;
    if (user.card.enabled === false) return false;
    return !!(user.card.expiresAt && Number(user.card.expiresAt) < Date.now());
}

function isUserActive(user: any): boolean {
    return !!user && (user.role === 'admin' || (!isUserBanned(user) && !isUserExpired(user)));
}

const EXPIRED_ALLOWED_PATHS = [
    '/user/me',
    '/user/renew',
    '/user/change-password',
    '/logout',
    '/ping',
    '/game-version',
    '/card/info',
];

function isPathAllowedWhenExpired(pathname: string): boolean {
    const raw = String(pathname || '');
    const path = raw.startsWith('/api/') ? raw.slice(4) : raw;
    return EXPIRED_ALLOWED_PATHS.some(prefix => path === prefix || path.startsWith(`${prefix}/`));
}

function invalidateToken(ctx: AdminContext, token: string): void {
    ctx.tokens.delete(token);
    ctx.tokenUserMap.delete(token);
    if (!ctx.io) return;
    for (const socket of ctx.io.sockets.sockets.values()) {
        if (String((socket.data as any)?.adminToken || '') === String(token)) {
            socket.disconnect(true);
        }
    }
}

function invalidateUserTokens(ctx: AdminContext, username: string): number {
    let count = 0;
    for (const [token, cached] of [...ctx.tokenUserMap.entries()]) {
        if (String(cached?.username || '') === String(username || '')) {
            invalidateToken(ctx, token);
            count++;
        }
    }
    return count;
}

function refreshTokenUser(ctx: AdminContext, token: string): any | null {
    const cached = ctx.tokenUserMap.get(token);
    if (!cached) return null;
    const fresh = userStore.getUserAuthState(cached.username);
    if (!fresh) {
        invalidateToken(ctx, token);
        return null;
    }
    ctx.tokenUserMap.set(token, fresh);
    return fresh;
}

function createAuthRequired(ctx: AdminContext) {
    return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
        const token = String(req.headers['x-admin-token'] || '');
        if (!token || !ctx.tokens.has(token)) {
            res.status(401).json({ ok: false, error: 'Unauthorized' });
            return;
        }

        const currentUser = refreshTokenUser(ctx, token);
        if (!currentUser) {
            res.status(401).json({ ok: false, error: 'Unauthorized' });
            return;
        }

        if (currentUser.role !== 'admin') {
            if (isUserBanned(currentUser)) {
                invalidateToken(ctx, token);
                res.status(403).json({ ok: false, error: '账号已被封禁，请联系管理员', errorType: 'banned' });
                return;
            }
            if (isUserExpired(currentUser) && !isPathAllowedWhenExpired(req.path)) {
                res.status(403).json({
                    ok: false,
                    error: '账号已过期，请续费后继续使用',
                    errorType: 'expired',
                });
                return;
            }
        }

        req.adminToken = token;
        req.currentUser = currentUser;

        const accountRef = String(req.headers['x-account-id'] || '').trim();
        if (accountRef && accountRef !== 'all' && currentUser.role !== 'admin') {
            const accountId = resolveAccId(ctx, accountRef, currentUser.username);
            if (!accountId || !checkAccountAccess(ctx, req, accountId)) {
                res.status(403).json({ ok: false, error: '无权访问此账号' });
                return;
            }
        }

        next();
    };
}

const createCheckUserAccess = createAuthRequired;

function adminRequired(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
    if (!req.currentUser || req.currentUser.role !== 'admin') {
        res.status(403).json({ ok: false, error: '需要管理员权限' });
        return;
    }
    next();
}

function createCleanupExpiredUsers(ctx: AdminContext): () => void {
    return () => {
        for (const [token, cached] of [...ctx.tokenUserMap.entries()]) {
            const fresh = userStore.getUserAuthState(cached?.username);
            if (!fresh) {
                invalidateToken(ctx, token);
                continue;
            }
            // Keep expired users logged in so they can redeem a renewal card;
            // only remove deleted or banned accounts.
            if (fresh.role !== 'admin' && fresh.card && fresh.card.enabled === false) {
                invalidateToken(ctx, token);
            }
        }
    };
}

function getAccountList(ctx: AdminContext, username: string | null = null): any[] {
    let accounts: any[] = [];
    try {
        if (ctx.provider && typeof ctx.provider.getAccounts === 'function') {
            const data = ctx.provider.getAccounts();
            if (Array.isArray(data?.accounts)) accounts = data.accounts;
        }
    } catch {
        // Fall back to persistent storage.
    }
    if (!accounts.length) {
        const data = store.getAccounts ? store.getAccounts() : { accounts: [] };
        accounts = Array.isArray(data.accounts) ? data.accounts : [];
    }
    const owner = String(username || '').trim();
    if (!owner) return accounts;
    return accounts.filter((account: any) => String(account.username || 'admin').trim() === owner);
}

function getAccountIds(ctx: AdminContext, username: string | null = null): string[] {
    return getAccountList(ctx, username).map((account: any) => String(account.id || '')).filter(Boolean);
}

function checkAccountAccess(ctx: AdminContext, req: AuthenticatedRequest, accountId: string): boolean {
    const currentUser = req.currentUser;
    if (!currentUser) return false;
    if (currentUser.role === 'admin') return true;
    const accounts = getAccountList(ctx, currentUser.username);
    return accounts.some((account: any) => String(account.id) === String(accountId));
}

function getAccessibleAccountIds(ctx: AdminContext, req: AuthenticatedRequest): string[] {
    const currentUser = req.currentUser;
    if (!currentUser) return [];
    if (currentUser.role === 'admin') return getAccountIds(ctx);
    return getAccountIds(ctx, currentUser.username);
}

function getAccessibleAccountIdsForUser(ctx: AdminContext, user: any): string[] {
    if (!user) return [];
    if (user.role === 'admin') return getAccountIds(ctx);
    return getAccountIds(ctx, user.username);
}

const isSoftRuntimeError = (err: any): boolean => {
    const message = String(typeof err === 'string' ? err : err?.message || '');
    return message === '账号未运行' || message === 'API Timeout';
};

function isGatewayProtocolError(err: any): boolean {
    const message = String(typeof err === 'string' ? err : err?.message || '').trim();
    // 服务名前缀与错误码拆成两次独立判断：原先 [\w-]+ 与 .*? 字符集重叠，会触发多项式回溯。
    const protocolCode = /^(?:[\w-]+\.)+[\w-]+/.test(message) && /\bcode=\d+(?:\s|$)/.test(message);
    return String(err?.name || '') === 'GatewayError'
        || typeof err?.errorMessage === 'string'
        || typeof err?.error_message === 'string'
        || protocolCode;
}

function getProtocolErrorMessage(err: any): string {
    const direct = String(err?.errorMessage || err?.error_message || '').trim();
    if (direct) return direct;

    const message = String(typeof err === 'string' ? err : err?.message || '').trim();
    if (!isGatewayProtocolError(err)) return '';
    // (.*) 本就覆盖空白，后面紧接 .trim()，去掉前置 \s* 以消除相邻量词的重叠回溯。
    return message.match(/\bcode=\d+\b(.*)$/)?.[1]?.trim() || '';
}

function handleApiError(res: Response, err: any): void {
    const protocolMessage = getProtocolErrorMessage(err);
    const payload: any = {
        ok: false,
        error: protocolMessage || (typeof err === 'string' ? err : err?.message) || 'Unknown error',
    };
    if (protocolMessage) payload.errorMessage = protocolMessage;
    const errorCode = Number(err?.code);
    if (Number.isFinite(errorCode) && errorCode !== 0) payload.errorCode = errorCode;
    if (isSoftRuntimeError(err) || isGatewayProtocolError(err)) {
        res.json(payload);
        return;
    }
    res.status(500).json(payload);
}

function resolveAccId(ctx: AdminContext, rawRef: any, username: string | null = null): string {
    const input = normalizeAccountRef(rawRef);
    if (!input) return '';

    const scopedAccounts = getAccountList(ctx, username);
    if (ctx.provider && typeof ctx.provider.resolveAccountId === 'function') {
        const resolvedByProvider = normalizeAccountRef(ctx.provider.resolveAccountId(input));
        if (resolvedByProvider && (!username || scopedAccounts.some((account: any) => String(account.id) === resolvedByProvider))) {
            return resolvedByProvider;
        }
    }
    return resolveAccountId(scopedAccounts, input) || input;
}

function getAccId(ctx: AdminContext, req: Request): string {
    const currentUser = (req as AuthenticatedRequest).currentUser;
    const username = currentUser && currentUser.role !== 'admin' ? currentUser.username : null;
    return resolveAccId(ctx, req.headers['x-account-id'], username);
}

function buildKnownFriendGidSettings(accountId: string): {
    knownFriendGids: any[];
    knownFriendGidSyncCooldownSec: number;
    friendsListCacheTtlSec: number;
} {
    return {
        knownFriendGids: store.getKnownFriendGids ? store.getKnownFriendGids(accountId) : [],
        knownFriendGidSyncCooldownSec: store.getKnownFriendGidSyncCooldownSec
            ? store.getKnownFriendGidSyncCooldownSec(accountId)
            : 600,
        friendsListCacheTtlSec: store.getFriendsListCacheTtlSec
            ? store.getFriendsListCacheTtlSec(accountId)
            : 60,
    };
}

module.exports = {
    getClientIp,
    issueToken,
    createAuthRequired,
    createCheckUserAccess,
    adminRequired,
    createCleanupExpiredUsers,
    invalidateToken,
    invalidateUserTokens,
    isUserBanned,
    isUserExpired,
    isUserActive,
    getAccountList,
    getAccountIds,
    checkAccountAccess,
    getAccessibleAccountIds,
    getAccessibleAccountIdsForUser,
    isSoftRuntimeError,
    isGatewayProtocolError,
    getProtocolErrorMessage,
    handleApiError,
    resolveAccId,
    getAccId,
    buildKnownFriendGidSettings,
};
