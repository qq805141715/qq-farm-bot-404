export {};
const fs = require('node:fs');
const crypto = require('node:crypto');
const { getDataFile, ensureDataDir } = require('../../config/runtime-paths');
const { writeJsonFileAtomic } = require('../../services/json-db');

const auth = require('./auth');

const USERS_FILE: string = getDataFile('users.json');
const CARDS_FILE: string = getDataFile('cards.json');
const LEGACY_ADMIN_FILE: string = getDataFile('admin.json');

const DEFAULT_ACCOUNT_LIMIT: number = 2;

interface UserCard {
    code: string;
    description: string;
    days: number;
    expiresAt: number | null;
    enabled: boolean;
}

interface User {
    username: string;
    password: string;
    role: 'admin' | 'user';
    cardCode?: string;
    card?: UserCard;
    accountLimit?: number;
    createdAt: number;
    mustChangePassword?: boolean;
    wxLoginConfig?: Record<string, any>;
    offlineReminder?: Record<string, any>;
    [key: string]: any;
}

interface Card {
    code: string;
    description: string;
    days: number;
    type: 'time' | 'quota';
    enabled: boolean;
    usedBy: string | null;
    usedAt: number | null;
    createdAt: number;
}

interface ValidationResult {
    username?: string;
    role?: string;
    cardCode?: string | null;
    card?: UserCard | null;
    accountLimit?: number;
    mustChangePassword?: boolean;
    error?: string;
    message?: string;
    remainingMs?: number;
}

interface RegisterResult {
    ok: boolean;
    error?: string;
    user?: {
        username: string;
        role: string;
        card: UserCard | undefined;
        accountLimit: number;
    };
}

interface RenewResult {
    ok: boolean;
    error?: string;
    card?: UserCard;
    accountLimit?: number;
    cardType?: string;
}

interface EditUpdates {
    newUsername?: string;
    password?: string;
    accountLimit?: number;
    isPermanent?: boolean;
    expiresAt?: number | null;
}

interface EditResult {
    ok: boolean;
    error?: string;
    user?: {
        username: string;
        role: string;
        card: UserCard | undefined;
        accountLimit: number;
    };
}

let users: User[] = [];
let cards: Card[] = [];

function normalizeUserCard(raw: any): UserCard | undefined {
    if (!raw || typeof raw !== 'object') return undefined;
    const days = Number(raw.days);
    return {
        code: String(raw.code || ''),
        description: String(raw.description || ''),
        days: Number.isFinite(days) ? days : 0,
        expiresAt: raw.expiresAt === null || raw.expiresAt === undefined
            ? null
            : (Number.isFinite(Number(raw.expiresAt)) ? Number(raw.expiresAt) : null),
        enabled: raw.enabled !== false,
    };
}

function normalizeUser(raw: any): User | null {
    if (!raw || typeof raw !== 'object') return null;
    const username = String(raw.username || '').trim();
    const password = String(raw.password || '');
    if (!username || !password) return null;
    const accountLimit = Number.parseInt(String(raw.accountLimit), 10);
    return {
        username,
        password,
        role: raw.role === 'admin' ? 'admin' : 'user',
        cardCode: raw.cardCode ? String(raw.cardCode) : undefined,
        card: normalizeUserCard(raw.card),
        accountLimit: Number.isFinite(accountLimit) && accountLimit >= 0 ? accountLimit : undefined,
        createdAt: Number(raw.createdAt) || Date.now(),
        mustChangePassword: raw.mustChangePassword === true ? true : undefined,
        wxLoginConfig: raw.wxLoginConfig && typeof raw.wxLoginConfig === 'object' ? raw.wxLoginConfig : undefined,
        offlineReminder: raw.offlineReminder && typeof raw.offlineReminder === 'object' ? raw.offlineReminder : undefined,
    };
}

function normalizeCard(raw: any): Card | null {
    if (!raw || typeof raw !== 'object') return null;
    const code = normalizeCardCode(raw.code);
    if (!code) return null;
    const type = raw.type === 'quota' ? 'quota' : 'time';
    const days = Number.parseInt(String(raw.days), 10);
    return {
        code,
        description: String(raw.description || ''),
        days: Number.isFinite(days) ? days : (type === 'quota' ? 1 : 30),
        type,
        enabled: raw.enabled !== false,
        usedBy: raw.usedBy ? String(raw.usedBy) : null,
        usedAt: raw.usedAt ? Number(raw.usedAt) : null,
        createdAt: Number(raw.createdAt) || Date.now(),
    };
}

function normalizeCardCode(input: unknown): string {
    return String(input || '').trim().toUpperCase();
}

const generateCardCode = (): string => {
    // Avoid ambiguous characters (0/O, 1/I/L) so card keys are easy to read.
    const chars = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
    for (let attempt = 0; attempt < 200; attempt++) {
        let code = '';
        for (let i = 0; i < 16; i++) {
            code += chars.charAt(crypto.randomInt(chars.length));
        }
        if (!cards.some(c => c.code === code)) return code;
    }
    throw new Error('生成卡密失败，请重试');
};

function loadUsers(): void {
    ensureDataDir();
    try {
        if (fs.existsSync(USERS_FILE)) {
            const data = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
            users = (Array.isArray(data.users) ? data.users : [])
                .map(normalizeUser)
                .filter(Boolean) as User[];
        } else {
            users = [];
        }
    } catch (e: any) {
        console.error('加载用户数据失败:', e.message);
        users = [];
    }
}

function saveUsers(): void {
    ensureDataDir();
    try {
        writeJsonFileAtomic(USERS_FILE, { users });
    } catch (e: any) {
        console.error('保存用户数据失败:', e.message);
    }
}

function loadCards(): void {
    ensureDataDir();
    try {
        if (fs.existsSync(CARDS_FILE)) {
            const data = JSON.parse(fs.readFileSync(CARDS_FILE, 'utf8'));
            cards = (Array.isArray(data.cards) ? data.cards : [])
                .map(normalizeCard)
                .filter(Boolean) as Card[];
        } else {
            cards = [];
        }
    } catch (e: any) {
        console.error('加载卡密数据失败:', e.message);
        cards = [];
    }
}

function saveCards(): void {
    ensureDataDir();
    try {
        writeJsonFileAtomic(CARDS_FILE, { cards });
    } catch (e: any) {
        console.error('保存卡密数据失败:', e.message);
    }
}

function initDefaultAdmin(): void {
    loadUsers();
    loadCards();
    if (users.length > 0 && users.some(u => u.role === 'admin')) return;

    let legacy: any = null;
    try {
        if (fs.existsSync(LEGACY_ADMIN_FILE)) {
            const data = JSON.parse(fs.readFileSync(LEGACY_ADMIN_FILE, 'utf8'));
            legacy = data?.admin || data;
        }
    } catch {
        legacy = null;
    }

    const username = String(legacy?.username || 'admin').trim() || 'admin';
    const legacyPassword = String(legacy?.password || '');
    const existing = users.find(u => u.username === username);
    if (existing) {
        existing.role = 'admin';
        if (existing.accountLimit === undefined) existing.accountLimit = DEFAULT_ACCOUNT_LIMIT;
        if (legacyPassword && !existing.password) existing.password = legacyPassword;
    } else {
        users.push({
            username,
            password: legacyPassword || auth.hashPassword('admin'),
            role: 'admin',
            accountLimit: DEFAULT_ACCOUNT_LIMIT,
            createdAt: Number(legacy?.createdAt) || Date.now(),
            mustChangePassword: legacy
                ? (legacy.mustChangePassword === true ? true : undefined)
                : true,
        });
    }
    saveUsers();
    console.log(legacy
        ? `[用户系统] 已从 admin.json 迁移管理员账号 ${username}`
        : '[用户系统] 已创建默认管理员账号 admin，默认密码 admin');
}

function validateUser(username: string, password: string, ip: string = 'unknown'): ValidationResult {
    username = String(username || '').trim();
    loadUsers();
    auth.loadLoginAttempts();

    const rateLimitResult = auth.checkRateLimit(ip);
    if (!rateLimitResult.allowed) {
        return {
            error: 'rate_limit',
            message: rateLimitResult.message,
            remainingMs: rateLimitResult.remainingMs
        };
    }

    const lockoutResult = auth.checkAccountLockout(username);
    if (lockoutResult.locked) {
        return {
            error: 'locked',
            message: lockoutResult.message,
            remainingMs: lockoutResult.remainingMs
        };
    }

    const user = users.find(u => u.username === username);
    if (!user) {
        auth.recordFailedAttempt(username);
        return { error: 'invalid_credentials', message: '用户名或密码错误' };
    }

    if (!auth.verifyPassword(password, user.password)) {
        const attemptResult = auth.recordFailedAttempt(username);
        if (attemptResult.locked) {
            return {
                error: 'locked',
                message: attemptResult.message
            };
        }
        return {
            error: 'invalid_credentials',
            message: `用户名或密码错误，剩余尝试次数: ${attemptResult.remainingAttempts}`
        };
    }

    auth.clearFailedAttempts(username);

    if (auth.needsRehash(user.password)) {
        user.password = auth.hashPassword(password);
        saveUsers();
        console.log(`[安全] 用户 ${username} 密码已升级为新哈希算法`);
    }

    return {
        username: user.username,
        role: user.role,
        cardCode: user.cardCode || null,
        card: user.card || null,
        accountLimit: user.accountLimit || DEFAULT_ACCOUNT_LIMIT,
        mustChangePassword: user.mustChangePassword === true,
    };
}

function registerUser(username: string, password: string, cardCode: string): RegisterResult {
    username = String(username || '').trim();
    cardCode = normalizeCardCode(cardCode);
    loadUsers();
    loadCards();

    if (!username || username.length < 3 || username.length > 32) {
        return { ok: false, error: '用户名长度需在3-32位之间' };
    }

    if (!/^\w+$/.test(username)) {
        return { ok: false, error: '用户名只能包含字母、数字和下划线' };
    }

    if (users.find(u => u.username === username)) {
        return { ok: false, error: '用户名已存在' };
    }

    const passwordValidation = auth.validatePasswordStrength(password);
    if (!passwordValidation.valid) {
        return { ok: false, error: passwordValidation.errors.join('；') };
    }

    const card = cards.find(c => c.code === cardCode);
    if (!card) {
        return { ok: false, error: '卡密不存在' };
    }

    if (!card.enabled) {
        return { ok: false, error: '卡密已被禁用' };
    }

    if (card.usedBy) {
        return { ok: false, error: '卡密已被使用' };
    }

    const cardType = card.type || 'time';
    if (cardType === 'quota') {
        return { ok: false, error: '注册只能使用时间卡密，额度卡密请登录后续费使用' };
    }
    if (card.days !== -1 && (!Number.isFinite(card.days) || card.days <= 0)) {
        return { ok: false, error: '卡密天数无效' };
    }

    const now = Date.now();

    const newUser: User = {
        username,
        password: auth.hashPassword(password),
        role: 'user',
        cardCode,
        card: {
            code: card.code,
            description: card.description,
            days: card.days,
            expiresAt: card.days === -1 ? null : (now + card.days * 24 * 60 * 60 * 1000),
            enabled: true
        },
        accountLimit: DEFAULT_ACCOUNT_LIMIT,
        createdAt: now
    };

    users.push(newUser);
    card.usedBy = username;
    card.usedAt = now;

    saveUsers();
    saveCards();

    auth.clearFailedAttempts(username);

    return { ok: true, user: { username: newUser.username, role: newUser.role, card: newUser.card, accountLimit: newUser.accountLimit! } };
}

function renewUser(username: string, cardCode: string): RenewResult {
    username = String(username || '').trim();
    cardCode = normalizeCardCode(cardCode);
    loadUsers();
    loadCards();

    const user = users.find(u => u.username === username);
    if (!user) {
        return { ok: false, error: '用户不存在' };
    }

    const card = cards.find(c => c.code === cardCode);
    if (!card) {
        return { ok: false, error: '卡密不存在' };
    }

    if (!card.enabled) {
        return { ok: false, error: '卡密已被禁用' };
    }

    if (card.usedBy) {
        return { ok: false, error: '卡密已被使用' };
    }

    const now = Date.now();
    const cardType = card.type || 'time';

    if (cardType === 'quota') {
        const increment = Number.isFinite(card.days) && card.days > 0 ? Math.floor(card.days) : 1;
        const currentLimit = user.accountLimit || DEFAULT_ACCOUNT_LIMIT;
        user.accountLimit = currentLimit + increment;
    } else {
        if (card.days !== -1 && (!Number.isFinite(card.days) || card.days <= 0)) {
            return { ok: false, error: '卡密天数无效' };
        }
        if (!user.card) {
            user.card = {
                code: card.code,
                description: card.description,
                days: 0,
                expiresAt: null,
                enabled: true
            };
        }

        const currentExpires = user.card!.expiresAt || 0;
        const currentDays = user.card!.days || 0;

        if (card.days === -1) {
            user.card!.expiresAt = null;
            user.card!.days = -1;
        } else if (user.card!.days === -1) {
            user.card!.expiresAt = null;
        } else {
            user.card!.days = currentDays + card.days;

            if (currentExpires && currentExpires > now) {
                user.card!.expiresAt = currentExpires + card.days * 24 * 60 * 60 * 1000;
            } else {
                user.card!.expiresAt = now + card.days * 24 * 60 * 60 * 1000;
            }
        }
    }

    card.usedBy = username;
    card.usedAt = now;

    saveUsers();
    saveCards();

    return { ok: true, card: user.card, accountLimit: user.accountLimit || DEFAULT_ACCOUNT_LIMIT, cardType };
}

function getAllUsers(): Array<{
    username: string;
    role: string;
    card?: UserCard;
    accountLimit: number;
    createdAt: number;
    mustChangePassword: boolean;
}> {
    loadUsers();
    return users.map(u => ({
        username: u.username,
        role: u.role,
        card: u.card,
        accountLimit: u.accountLimit || DEFAULT_ACCOUNT_LIMIT,
        createdAt: u.createdAt,
        mustChangePassword: u.mustChangePassword === true,
    }));
}

function getUserAuthState(username: string): {
    username: string;
    role: 'admin' | 'user';
    card: UserCard | null;
    accountLimit: number;
    mustChangePassword: boolean;
} | null {
    loadUsers();
    const user = users.find(u => u.username === String(username || '').trim());
    if (!user) return null;
    return {
        username: user.username,
        role: user.role,
        card: user.card || null,
        accountLimit: user.accountLimit || DEFAULT_ACCOUNT_LIMIT,
        mustChangePassword: user.mustChangePassword === true,
    };
}

function updateUser(username: string, updates: Partial<Pick<User, 'card'>> & { expiresAt?: number | null; enabled?: boolean }): Pick<User, 'username' | 'role' | 'card' | 'accountLimit'> | null {
    username = String(username || '').trim();
    loadUsers();
    const user = users.find(u => u.username === username);
    if (!user) return null;

    if (updates.expiresAt !== undefined) {
        if (!user.card) user.card = {} as UserCard;
        user.card!.expiresAt = updates.expiresAt === null ? null : Number(updates.expiresAt);
        user.card!.days = updates.expiresAt === null ? -1 : user.card!.days;
    }

    if (updates.enabled !== undefined) {
        if (!user.card) user.card = {} as UserCard;
        user.card!.enabled = updates.enabled;
    }

    saveUsers();

    return { username: user.username, role: user.role, card: user.card, accountLimit: user.accountLimit || DEFAULT_ACCOUNT_LIMIT };
}

function editUser(oldUsername: string, updates: EditUpdates): EditResult {
    oldUsername = String(oldUsername || '').trim();
    loadUsers();

    const user = users.find(u => u.username === oldUsername);
    if (!user) {
        return { ok: false, error: '用户不存在' };
    }

    const originalUsername = user.username;
    const nextUsername = updates.newUsername ? String(updates.newUsername).trim() : '';
    if (nextUsername && nextUsername !== originalUsername) {
        if (!/^\w{3,32}$/.test(nextUsername)) {
            return { ok: false, error: '用户名只能包含字母、数字和下划线，长度3-32位' };
        }
        const existingUser = users.find(u => u.username === nextUsername);
        if (existingUser) {
            return { ok: false, error: '用户名已存在' };
        }
        user.username = nextUsername;
    }

    if (updates.password) {
        const passwordValidation = auth.validatePasswordStrength(updates.password);
        if (!passwordValidation.valid) {
            return { ok: false, error: passwordValidation.errors.join('；') };
        }
        user.password = auth.hashPassword(updates.password);
        delete user.mustChangePassword;
    }

    if (updates.accountLimit !== undefined) {
        const parsed = Number.parseInt(String(updates.accountLimit), 10);
        user.accountLimit = Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_ACCOUNT_LIMIT;
    }

    if (updates.isPermanent) {
        if (!user.card) user.card = {} as UserCard;
        user.card!.days = -1;
        user.card!.expiresAt = null;
    } else if (updates.expiresAt !== undefined) {
        if (!user.card) user.card = {} as UserCard;
        if (updates.expiresAt === null) {
            user.card!.days = -1;
            user.card!.expiresAt = null;
        } else {
            const now = Date.now();
            const expiresAt = Number.parseInt(String(updates.expiresAt), 10);
            user.card!.expiresAt = expiresAt;
            const diffMs = expiresAt - now;
            const diffDays = Math.ceil(diffMs / (24 * 60 * 60 * 1000));
            user.card!.days = diffDays > 0 ? diffDays : 0;
        }
    }

    if (user.username !== originalUsername) {
        // Card usedBy and account ownership follow the renamed user.
        loadCards();
        let cardsChanged = false;
        for (const card of cards) {
            if (card.usedBy === originalUsername) {
                card.usedBy = user.username;
                cardsChanged = true;
            }
        }
        if (cardsChanged) saveCards();
    }

    saveUsers();

    return {
        ok: true,
        user: {
            username: user.username,
            role: user.role,
            card: user.card,
            accountLimit: user.accountLimit || DEFAULT_ACCOUNT_LIMIT
        }
    };
}

function getAllCards(): Card[] {
    loadCards();
    return cards;
}

function normalizeCardDays(days: any, type: 'time' | 'quota'): number {
    const parsed = Number.parseInt(String(days), 10);
    if (type === 'quota') return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
    if (parsed === -1) return -1;
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 30;
}

function createCard(description: string, days: number, type: 'time' | 'quota' = 'time'): Card {
    loadCards();
    const cardType = type === 'quota' ? 'quota' : 'time';

    const newCard: Card = {
        code: generateCardCode(),
        description: String(description || '').trim(),
        days: normalizeCardDays(days, cardType),
        type: cardType,
        enabled: true,
        usedBy: null,
        usedAt: null,
        createdAt: Date.now()
    };

    cards.push(newCard);
    saveCards();

    return newCard;
}

function createCardsBatch(description: string, days: number, count: number, type: 'time' | 'quota' = 'time'): Card[] {
    loadCards();

    const createdCards: Card[] = [];
    const countNum = Math.min(Math.max(Number.parseInt(String(count), 10) || 1, 1), 100);
    const cardType = type === 'quota' ? 'quota' : 'time';
    const daysNum = normalizeCardDays(days, cardType);

    for (let i = 0; i < countNum; i++) {
        const newCard: Card = {
            code: generateCardCode(),
            description: String(description || '').trim(),
            days: daysNum,
            type: cardType,
            enabled: true,
            usedBy: null,
            usedAt: null,
            createdAt: Date.now()
        };
        cards.push(newCard);
        createdCards.push(newCard);
    }

    saveCards();

    return createdCards;
}

function updateCard(code: string, updates: Partial<Pick<Card, 'description' | 'enabled'>>): Card | null {
    loadCards();
    code = normalizeCardCode(code);
    const card = cards.find(c => c.code === code);
    if (!card) return null;

    if (updates.description !== undefined) {
        card.description = String(updates.description || '').trim();
    }

    if (updates.enabled !== undefined) {
        card.enabled = updates.enabled !== false;
    }

    saveCards();
    return card;
}

function deleteCard(code: string): boolean {
    loadCards();
    code = normalizeCardCode(code);
    const idx = cards.findIndex(c => c.code === code);
    if (idx === -1) return false;

    cards.splice(idx, 1);
    saveCards();
    return true;
}

function deleteCardsBatch(codes: string[]): { ok: boolean; error?: string; deletedCount?: number; notFoundCount?: number; notFoundCodes?: string[] } {
    loadCards();
    if (!Array.isArray(codes) || codes.length === 0) {
        return { ok: false, error: '请提供要删除的卡密列表' };
    }

    let deletedCount = 0;
    const notFoundCodes: string[] = [];

    for (const rawCode of codes) {
        const code = normalizeCardCode(rawCode);
        const idx = cards.findIndex(c => c.code === code);
        if (idx !== -1) {
            cards.splice(idx, 1);
            deletedCount++;
        } else {
            notFoundCodes.push(code);
        }
    }

    saveCards();
    return {
        ok: true,
        deletedCount,
        notFoundCount: notFoundCodes.length,
        notFoundCodes: notFoundCodes.length > 0 ? notFoundCodes : undefined
    };
}

function deleteUser(username: string, forceDeleteAdmin: boolean = false): { ok: boolean; error?: string } {
    loadUsers();
    const idx = users.findIndex(u => u.username === username);
    if (idx === -1) return { ok: false, error: '用户不存在' };

    if (!forceDeleteAdmin && users[idx].role === 'admin') {
        return { ok: false, error: '不能删除管理员账号' };
    }

    users.splice(idx, 1);
    saveUsers();
    return { ok: true };
}

function changePassword(username: string, oldPassword: string, newPassword: string): { ok: boolean; error?: string; message?: string } {
    loadUsers();
    const user = users.find(u => u.username === username);
    if (!user) {
        return { ok: false, error: '用户不存在' };
    }

    if (!auth.verifyPassword(oldPassword, user.password)) {
        return { ok: false, error: '当前密码错误' };
    }

    const passwordValidation = auth.validatePasswordStrength(newPassword);
    if (!passwordValidation.valid) {
        return { ok: false, error: passwordValidation.errors.join('；') };
    }

    user.password = auth.hashPassword(newPassword);
    if (user.mustChangePassword) {
        delete user.mustChangePassword;
    }

    saveUsers();
    return { ok: true, message: '密码修改成功' };
}

function saveWxLoginConfig(username: string, config: Record<string, any>): { ok: boolean; error?: string; config?: Record<string, any> } {
    loadUsers();
    const user = users.find(u => u.username === username);
    if (!user) {
        return { ok: false, error: '用户不存在' };
    }

    user.wxLoginConfig = {
        ...config,
        updatedAt: Date.now()
    };

    saveUsers();
    return { ok: true, config: user.wxLoginConfig };
}

function getWxLoginConfig(username: string): { ok: boolean; error?: string; config?: Record<string, any> | null } {
    loadUsers();
    const user = users.find(u => u.username === username);
    if (!user) {
        return { ok: false, error: '用户不存在' };
    }

    return { ok: true, config: user.wxLoginConfig || null };
}

function getUserOfflineReminder(username: string): Record<string, any> | null {
    loadUsers();
    const user = users.find(u => u.username === String(username || '').trim());
    if (!user || !user.offlineReminder || typeof user.offlineReminder !== 'object') return null;
    return { ...user.offlineReminder };
}

function setUserOfflineReminder(username: string, config: Record<string, any>): Record<string, any> | null {
    loadUsers();
    const user = users.find(u => u.username === String(username || '').trim());
    if (!user) return null;
    user.offlineReminder = config && typeof config === 'object' ? { ...config } : {};
    saveUsers();
    return { ...user.offlineReminder };
}

function getUserAccountLimit(username: string): number {
    loadUsers();
    const user = users.find(u => u.username === String(username || '').trim());
    if (!user) {
        return DEFAULT_ACCOUNT_LIMIT;
    }
    return user.accountLimit === undefined ? DEFAULT_ACCOUNT_LIMIT : user.accountLimit;
}

function canAddAccount(username: string, currentCount: number = 0): { canAdd: boolean; current: number; limit: number } {
    loadUsers();
    const user = users.find(u => u.username === String(username || '').trim());
    if (!user) {
        return { canAdd: false, current: currentCount, limit: DEFAULT_ACCOUNT_LIMIT };
    }

    if (user.role === 'admin') {
        return { canAdd: true, current: currentCount, limit: -1 };
    }

    const limit = user.accountLimit === undefined ? DEFAULT_ACCOUNT_LIMIT : user.accountLimit;
    return { canAdd: currentCount < limit, current: currentCount, limit };
}

module.exports = {
    loadUsers,
    saveUsers,
    loadCards,
    saveCards,
    initDefaultAdmin,
    validateUser,
    registerUser,
    renewUser,
    getAllUsers,
    getUserAuthState,
    updateUser,
    editUser,
    getAllCards,
    createCard,
    createCardsBatch,
    updateCard,
    deleteCard,
    deleteCardsBatch,
    deleteUser,
    changePassword,
    saveWxLoginConfig,
    getWxLoginConfig,
    getUserOfflineReminder,
    setUserOfflineReminder,
    getUserAccountLimit,
    canAddAccount,
    generateCardCode,
    normalizeCardCode,
    DEFAULT_ACCOUNT_LIMIT,
};
