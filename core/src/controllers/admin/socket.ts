/**
 * Socket.IO setup and realtime emit functions.
 */
import type { AdminContext } from './context';
export {};

const { Server } = require('socket.io');
const SocketIOServer = Server;

const {
    resolveAccId,
    getAccessibleAccountIdsForUser,
    isUserBanned,
    isUserExpired,
} = require('./middleware');

function applySocketSubscription(ctx: AdminContext, socket: any, accountRef: string = '', user: any = null): void {
    const incoming = String(accountRef || '').trim();
    const scopedUsername = user && user.role !== 'admin' ? user.username : null;
    const resolved = incoming && incoming !== 'all' ? resolveAccId(ctx, incoming, scopedUsername) : '';

    for (const room of socket.rooms) {
        if (room.startsWith('account:')) socket.leave(room);
    }

    if (resolved) {
        const accessible = user ? getAccessibleAccountIdsForUser(ctx, user) : [];
        if (user && user.role !== 'admin' && !accessible.includes(resolved)) {
            socket.emit('subscription:error', { error: '无权访问此账号' });
            socket.data.accountId = '';
            return;
        }
        socket.join(`account:${resolved}`);
        socket.data.accountId = resolved;
    } else if (!user || user.role === 'admin') {
        socket.join('account:all');
        socket.data.accountId = '';
    } else {
        socket.data.accountId = '';
    }
    socket.emit('subscribed', { accountId: socket.data.accountId || 'all' });

    try {
        const targetId = socket.data.accountId || '';
        if (targetId && ctx.provider && typeof ctx.provider.getStatus === 'function') {
            const currentStatus = ctx.provider.getStatus(targetId);
            socket.emit('status:update', { accountId: targetId, status: currentStatus });
        }
        if (ctx.provider && typeof ctx.provider.getLogs === 'function') {
            // 逐块务农日志密集，前端先聚合再截断，快照给足原始行以免聚合前被裁掉。
            let currentLogs: any[] = ctx.provider.getLogs(targetId, { limit: 500 });
            if (!Array.isArray(currentLogs)) currentLogs = [];
            if (user && user.role !== 'admin') {
                const accessible = getAccessibleAccountIdsForUser(ctx, user);
                currentLogs = currentLogs.filter((entry: any) => {
                    const id = String(entry?.accountId || entry?.id || '');
                    return !id || accessible.includes(id);
                });
            }

            socket.emit('logs:snapshot', {
                accountId: targetId || 'all',
                logs: currentLogs,
            });
        }
        if (ctx.provider && typeof ctx.provider.getAccountLogs === 'function') {
            let currentAccountLogs: any[] = ctx.provider.getAccountLogs(100);
            if (!Array.isArray(currentAccountLogs)) currentAccountLogs = [];
            if (user && user.role !== 'admin') {
                const accessible = getAccessibleAccountIdsForUser(ctx, user);
                currentAccountLogs = currentAccountLogs.filter((entry: any) => {
                    const id = String(entry?.accountId || entry?.id || '');
                    return !id || accessible.includes(id);
                });
            }

            socket.emit('account-logs:snapshot', {
                logs: currentAccountLogs,
            });
        }
    } catch {
        // ignore snapshot push errors
    }
}

function setupSocketIO(ctx: AdminContext): void {
    ctx.io = new SocketIOServer(ctx.server as any, {
        path: '/socket.io',
        cors: {
            origin: '*',
            methods: ['GET', 'POST'],
            allowedHeaders: ['x-admin-token', 'x-account-id'],
        },
    });

    ctx.io.use((socket: any, next: (err?: Error) => void) => {
        const authToken = socket.handshake.auth && socket.handshake.auth.token
            ? String(socket.handshake.auth.token)
            : '';
        const headerToken = socket.handshake.headers && socket.handshake.headers['x-admin-token']
            ? String(socket.handshake.headers['x-admin-token'])
            : '';
        const token = authToken || headerToken;
        if (!token || !ctx.tokens.has(token)) {
            return next(new Error('Unauthorized'));
        }
        const currentUser = ctx.tokenUserMap.get(token);
        if (!currentUser) {
            return next(new Error('Unauthorized'));
        }
        if (isUserBanned(currentUser)) {
            return next(new Error('账号已被封禁'));
        }
        if (isUserExpired(currentUser)) {
            return next(new Error('账号已过期，请续费'));
        }
        socket.data.adminToken = token;
        socket.data.currentUser = currentUser;
        return next();
    });

    ctx.io.on('connection', (socket: any) => {
        const initialAccountRef = (socket.handshake.auth && socket.handshake.auth.accountId)
            || (socket.handshake.query && socket.handshake.query.accountId)
            || '';
        applySocketSubscription(ctx, socket, initialAccountRef, socket.data.currentUser);
        socket.emit('ready', { ok: true, ts: Date.now() });

        socket.on('subscribe', (payload: any) => {
            const body = (payload && typeof payload === 'object') ? payload : {};
            applySocketSubscription(ctx, socket, body.accountId || '', socket.data.currentUser);
        });
    });
}

function emitRealtimeStatus(ctx: AdminContext, accountId: string, status: any): void {
    if (!ctx.io) return;
    const id = String(accountId || '').trim();
    if (!id) return;

    // 推送到特定账号房间（只有订阅了该账号的用户能收到）
    ctx.io.to(`account:${id}`).emit('status:update', { accountId: id, status });
}

function emitRealtimeLog(ctx: AdminContext, entry: any): void {
    if (!ctx.io) return;
    const payload = (entry && typeof entry === 'object') ? entry : {};
    const id = String(payload.accountId || '').trim();

    // 如果没有指定账号ID，不推送给任何人（防止数据泄露）
    if (!id) return;

    // 推送到特定账号房间（只有订阅了该账号的用户能收到）
    ctx.io.to(`account:${id}`).emit('log:new', payload);
}

function emitRealtimeAccountLog(ctx: AdminContext, entry: any): void {
    if (!ctx.io) return;
    const payload = (entry && typeof entry === 'object') ? entry : {};
    const id = String(payload.accountId || '').trim();

    // 如果没有指定账号ID，不推送给任何人（防止数据泄露）
    if (!id) return;

    // 推送到特定账号房间（只有订阅了该账号的用户能收到）
    ctx.io.to(`account:${id}`).emit('account-log:new', payload);
}

module.exports = {
    setupSocketIO,
    emitRealtimeStatus,
    emitRealtimeLog,
    emitRealtimeAccountLog,
};
