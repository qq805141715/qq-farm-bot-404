import type { NextFunction, Request, Response } from 'express';
import type { AdminContext } from './context';
export {};

const crypto = require('node:crypto');
const store = require('../../models/store');
const userStore = require('../../models/user-store');
const { normalizeAccountRef, resolveAccountId } = require('../../services/account-resolver');
const { isPathAllowedWhenExpired } = require('../admin-session-manager');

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

function isElevated(user: any): boolean {
    return user?.role === 'admin' || user?.role === 'super_admin';
}

function isUserBanned(user: any): boolean {
    return userStore.isUserBannedState(user);
}

function isUserExpired(user: any): boolean {
    return userStore.isUserExpiredState(user);
}

function isUserActive(user: any): boolean {
    return !!user && (isElevated(user) || (!isUserBanned(user) && !isUserExpired(user)));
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
        try {
            const data = store.getAccounts ? store.getAccounts() : { accounts: [] };
            accounts = Array.isArray(data.accounts) ? data.accounts : [];
        } catch {
            accounts = [];
        }
    }
    const owner = String(username || '').trim();
    if (!owner) return accounts;
    return accounts.filter(account => String(account?.username || 'admin').trim() === owner);
}

function getAccountIds(ctx: AdminContext, username: string | null = null): string[] {
    return getAccountList(ctx, username)
        .map((account: any) => String(account?.id || ''))
        .filter(Boolean);
}

function resolveCurrentUser(reqOrUser: any): any {
    if (!reqOrUser) return null;
    if (Object.prototype.hasOwnProperty.call(reqOrUser, 'currentUser')) {
        return reqOrUser.currentUser || null;
    }
    return reqOrUser.username ? reqOrUser : null;
}

function checkAccountAccess(ctx: AdminContext, reqOrUser: any, accountId: string): boolean {
    const currentUser = resolveCurrentUser(reqOrUser);
    if (!currentUser || !String(accountId || '').trim()) return false;
    const accessible = getAccountIds(ctx, currentUser.username);
    return accessible.includes(String(accountId));
}

function getAccessibleAccountIdsForUser(ctx: AdminContext, user: any): string[] {
    if (!user || !user.username) return [];
    return getAccountIds(ctx, user.username);
}

function getAccessibleAccountIds(ctx: AdminContext, req: Request): string[] {
    return getAccessibleAccountIdsForUser(ctx, (req as AuthenticatedRequest).currentUser);
}

function resolveAccId(ctx: AdminContext, rawRef: any, username: string | null = null): string {
    const input = normalizeAccountRef(rawRef);
    if (!input) return '';

    const scopedAccounts = getAccountList(ctx, username);
    if (ctx.provider && typeof ctx.provider.resolveAccountId === 'function') {
        const resolvedByProvider = normalizeAccountRef(ctx.provider.resolveAccountId(input));
        if (resolvedByProvider && (!username || scopedAccounts.some(account => String(account?.id) === resolvedByProvider))) {
            return resolvedByProvider;
        }
    }
    return resolveAccountId(scopedAccounts, input) || (username ? '' : input);
}

function getAccId(ctx: AdminContext, req: Request): string {
    const currentUser = (req as AuthenticatedRequest).currentUser;
    const username = currentUser ? currentUser.username : null;
    return resolveAccId(ctx, req.headers['x-account-id'], username);
}

function createAuthRequired(ctx: AdminContext) {
    return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
        const token = String(req.headers['x-admin-token'] || '');
        if (!token || !ctx.tokens.has(token)) {
            res.status(401).json({ ok: false, error: 'Unauthorized' });
            return;
        }

        let currentUser = req.currentUser;
        if (!currentUser) {
            const cached = ctx.tokenUserMap.get(token);
            if (!cached || !cached.username) {
                res.status(401).json({ ok: false, error: 'Unauthorized' });
                return;
            }
            const fresh = userStore.getUserAuthState(cached.username);
            if (!fresh) {
                res.status(401).json({ ok: false, error: 'Unauthorized' });
                return;
            }
            currentUser = fresh;
            ctx.tokenUserMap.set(token, fresh);
        }

        if (!isElevated(currentUser)) {
            if (isUserBanned(currentUser)) {
                res.status(403).json({ ok: false, error: '账号已被封禁，请联系管理员', errorType: 'banned' });
                return;
            }
            if (isUserExpired(currentUser) && !isPathAllowedWhenExpired(req.path)) {
                res.status(403).json({ ok: false, error: '账号已过期，请续费后继续使用', errorType: 'expired' });
                return;
            }
        }

        req.adminToken = token;
        req.currentUser = currentUser;

        const accountRef = String(req.headers['x-account-id'] || '').trim();
        if (accountRef && accountRef !== 'all') {
            const accountId = resolveAccId(ctx, accountRef, currentUser.username);
            if (!accountId || !checkAccountAccess(ctx, currentUser, accountId)) {
                res.status(403).json({ ok: false, error: '无权访问此账号' });
                return;
            }
        }

        next();
    };
}

function adminRequired(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
    if (!isElevated(req.currentUser)) {
        res.status(403).json({ ok: false, error: '需要管理员权限' });
        return;
    }
    next();
}

// 启动/停号过程中 Worker 尚未就绪、连接正在切换都属于预期状态，不能按内部错误返回 500；
// 否则前端会在扫码登录后的启动窗口里误报“服务器错误 500”，并把正常启动显示成失败。
const SOFT_RUNTIME_ERRORS = [
    '账号未运行',
    '账号未连接',
    '账号已离线',
    '账号连接已断开',
    '连接未打开',
    '账号尚未登录',
];

const isSoftRuntimeError = (err: any): boolean => {
    const message = String(typeof err === 'string' ? err : err?.message || '').trim();
    if (message === 'API Timeout' || message === 'Request Timeout') return true;
    return SOFT_RUNTIME_ERRORS.some(prefix => message === prefix
        || message.startsWith(`${prefix}:`)
        || message.startsWith(`${prefix} `));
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
    isElevated,
    isUserBanned,
    isUserExpired,
    isUserActive,
    createAuthRequired,
    adminRequired,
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
