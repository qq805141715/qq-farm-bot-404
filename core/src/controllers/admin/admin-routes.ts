import type { Application, Request, Response } from 'express';
import type { AdminContext } from './context';
export {};

/**
 * Admin-only routes for user management and card-key management.
 * The optional free card-claim feature from the old single-user version is
 * intentionally not ported.
 */

const store = require('../../models/store');
const userStore = require('../../models/user-store');
const { syncGuardCredentials } = require('../../services/guard-sync');

const {
    createAuthRequired,
    adminRequired,
    invalidateToken,
    invalidateUserTokens,
    getAccountList,
    handleApiError,
} = require('./middleware');

function refreshUserTokens(ctx: AdminContext, username: string): void {
    const fresh = userStore.getUserAuthState(username);
    for (const [token, cached] of ctx.tokenUserMap.entries()) {
        if (String(cached?.username || '') === String(username)) {
            if (fresh) ctx.tokenUserMap.set(token, fresh);
            else invalidateToken(ctx, token);
        }
    }
}

function mountAdminRoutes(app: Application, ctx: AdminContext): void {
    const authRequired = createAuthRequired(ctx);

    // ============ Cards ============
    app.get('/api/admin/cards', authRequired, adminRequired, (_req: Request, res: Response) => {
        try {
            res.json({ ok: true, data: userStore.getAllCards() });
        } catch (e: any) {
            handleApiError(res, e);
        }
    });

    app.post('/api/admin/cards', authRequired, adminRequired, (req: Request, res: Response) => {
        try {
            const { description, days, count, type } = req.body || {};
            if (!description || days === undefined) {
                return res.status(400).json({ ok: false, error: '请提供描述和天数' });
            }
            const cardType = type === 'quota' ? 'quota' : 'time';
            const countNum = Number.parseInt(String(count), 10) || 1;
            if (countNum > 1) {
                const cards = userStore.createCardsBatch(description, days, countNum, cardType);
                return res.json({ ok: true, data: cards, batch: true, count: cards.length });
            }
            const card = userStore.createCard(description, days, cardType);
            return res.json({ ok: true, data: card });
        } catch (e: any) {
            handleApiError(res, e);
        }
    });

    // Must be declared before /:code.
    app.post('/api/admin/cards/batch-delete', authRequired, adminRequired, (req: Request, res: Response) => {
        try {
            const { codes } = req.body || {};
            if (!Array.isArray(codes) || codes.length === 0) {
                return res.status(400).json({ ok: false, error: '请提供要删除的卡密列表' });
            }
            return res.json(userStore.deleteCardsBatch(codes));
        } catch (e: any) {
            handleApiError(res, e);
        }
    });

    app.post('/api/admin/cards/:code', authRequired, adminRequired, (req: Request, res: Response) => {
        try {
            const card = userStore.updateCard(req.params.code, req.body || {});
            if (!card) {
                return res.status(404).json({ ok: false, error: '卡密不存在' });
            }
            return res.json({ ok: true, data: card });
        } catch (e: any) {
            handleApiError(res, e);
        }
    });

    app.delete('/api/admin/cards/:code', authRequired, adminRequired, (req: Request, res: Response) => {
        try {
            if (!userStore.deleteCard(req.params.code)) {
                return res.status(404).json({ ok: false, error: '卡密不存在' });
            }
            return res.json({ ok: true });
        } catch (e: any) {
            handleApiError(res, e);
        }
    });

    // ============ Users ============
    app.get('/api/admin/users', authRequired, adminRequired, (_req: Request, res: Response) => {
        try {
            res.json({ ok: true, data: userStore.getAllUsers() });
        } catch (e: any) {
            handleApiError(res, e);
        }
    });

    // Toggle ban / change expiry.
    app.post('/api/admin/users/:username', authRequired, adminRequired, (req: Request, res: Response) => {
        try {
            const username = String(req.params.username || '').trim();
            const updates = req.body || {};
            const user = userStore.updateUser(username, updates);
            if (!user) {
                return res.status(404).json({ ok: false, error: '用户不存在' });
            }
            if (updates.enabled === false) {
                invalidateUserTokens(ctx, username);
            } else {
                refreshUserTokens(ctx, username);
            }
            return res.json({ ok: true, data: user });
        } catch (e: any) {
            handleApiError(res, e);
        }
    });

    // Edit username / password / account limit / expiry.
    app.post('/api/admin/users/:username/edit', authRequired, adminRequired, (req: Request, res: Response) => {
        try {
            const oldUsername = String(req.params.username || '').trim();
            const { newUsername, password, accountLimit, expiresAt, isPermanent } = req.body || {};
            const result = userStore.editUser(oldUsername, {
                newUsername,
                password,
                accountLimit,
                expiresAt,
                isPermanent,
            });
            if (!result.ok) {
                return res.status(400).json(result);
            }

            if (result.user && result.user.username !== oldUsername) {
                store.renameAccountOwner(oldUsername, result.user.username);
            }
            if (password || (result.user && result.user.username !== oldUsername)) {
                syncGuardCredentials(oldUsername, {
                    newUsername: result.user?.username,
                    newPassword: password || undefined,
                });
            }
            if (password) {
                invalidateUserTokens(ctx, oldUsername);
            }
            refreshUserTokens(ctx, result.user?.username || oldUsername);
            if (oldUsername !== result.user?.username) {
                refreshUserTokens(ctx, oldUsername);
            }
            return res.json({ ok: true, data: result.user });
        } catch (e: any) {
            handleApiError(res, e);
        }
    });

    app.delete('/api/admin/users/:username', authRequired, adminRequired, (req: Request, res: Response) => {
        try {
            const username = String(req.params.username || '').trim();
            const currentUser = (req as any).currentUser;
            if (currentUser?.username === username) {
                return res.status(400).json({ ok: false, error: '不能删除自己的账号' });
            }

            const accounts = getAccountList(ctx, username);
            for (const account of accounts) {
                try {
                    if (ctx.provider?.stopAccount) ctx.provider.stopAccount(account.id);
                } catch {
                    // A stopped/offline account must not block deletion.
                }
            }
            userStore.deleteUser(username, true);
            store.deleteAccountsByUser(username);
            invalidateUserTokens(ctx, username);
            return res.json({ ok: true, deletedAccounts: accounts.length });
        } catch (e: any) {
            handleApiError(res, e);
        }
    });

    app.post('/api/admin/users/:username/renew', authRequired, adminRequired, (req: Request, res: Response) => {
        try {
            const username = String(req.params.username || '').trim();
            const cardCode = String(req.body?.cardCode || '').trim();
            if (!cardCode) {
                return res.status(400).json({ ok: false, error: '请提供卡密' });
            }
            const result = userStore.renewUser(username, cardCode);
            if (!result.ok) {
                return res.status(400).json(result);
            }
            refreshUserTokens(ctx, username);
            return res.json({
                ok: true,
                data: {
                    card: result.card,
                    accountLimit: result.accountLimit,
                    cardType: result.cardType,
                },
            });
        } catch (e: any) {
            handleApiError(res, e);
        }
    });
}

module.exports = { mountAdminRoutes };
