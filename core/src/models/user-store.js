const fs = require('node:fs');
const crypto = require('node:crypto');
const { getDataFile, ensureDataDir } = require('../config/runtime-paths');
const { writeJsonFileAtomic } = require('../services/json-db');

// ==================== 文件路径 ====================

const USERS_FILE = getDataFile('users.json');
const CARDS_FILE = getDataFile('cards.json');
const LOGIN_ATTEMPTS_FILE = getDataFile('login-attempts.json');
const LOGIN_LOGS_FILE = getDataFile('login-logs.json');
const CARD_CLAIM_FILE = getDataFile('card-claim.json');
const LEGACY_ADMIN_FILE = getDataFile('admin.json');

// ==================== 常量 ====================

const DEFAULT_ACCOUNT_LIMIT = 1;
const MAX_ACCOUNT_LIMIT = 10000;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

// 卡密领取状态（全新/不可读的配置一律默认关闭，只有文件里显式 enabled 才开启）
let cardClaimEnabled = false;
let cardClaimRecords = [];

// PBKDF2 参数
const SALT_LENGTH = 32;
const ITERATIONS = 100000;
const KEY_LENGTH = 64;
const DIGEST = 'sha512';

// 登录限制
const MAX_LOGIN_ATTEMPTS = 5;
const LOCKOUT_DURATION = 15 * 60 * 1000;       // 15 分钟
const RATE_LIMIT_WINDOW = 60 * 1000;            // 1 分钟
const MAX_ATTEMPTS_PER_IP = 6;
const MAX_PUBLIC_ATTEMPTS_PER_IP = 30;

const CARD_CLAIM_COOLDOWN_MS = 24 * HOUR_MS;
const CARD_CLAIM_RECORD_TTL_MS = 30 * DAY_MS;

const USERNAME_RE = /^\w{3,32}$/;

// ==================== 通用工具 ====================

function normalizeCardCode(input) {
    return String(input || '').trim().toUpperCase();
}

function normalizeUsername(input) {
    return String(input || '').trim();
}

function safeEqualHex(a, b) {
    try {
        const left = Buffer.from(String(a || ''), 'hex');
        const right = Buffer.from(String(b || ''), 'hex');
        return left.length > 0 && left.length === right.length && crypto.timingSafeEqual(left, right);
    } catch {
        return false;
    }
}

function writeJsonFile(file, data) {
    ensureDataDir();
    writeJsonFileAtomic(file, data);
}

let usersLoadFailed = false;
let cardsLoadFailed = false;

// ==================== 登录尝试追踪 ====================

let loginAttempts = {};

function loadLoginAttempts() {
    try {
        ensureDataDir();
        if (fs.existsSync(LOGIN_ATTEMPTS_FILE)) {
            const data = JSON.parse(fs.readFileSync(LOGIN_ATTEMPTS_FILE, 'utf8'));
            loginAttempts = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
        } else {
            loginAttempts = {};
        }
    } catch {
        loginAttempts = {};
    }
}

function saveLoginAttempts() {
    try {
        writeJsonFile(LOGIN_ATTEMPTS_FILE, loginAttempts);
    } catch (err) {
        console.error('保存登录尝试记录失败:', err.message);
    }
}

function cleanExpiredAttempts() {
    const now = Date.now();
    let changed = false;

    for (const key of Object.keys(loginAttempts)) {
        const entry = loginAttempts[key];
        if (!entry || typeof entry !== 'object') {
            delete loginAttempts[key];
            changed = true;
            continue;
        }
        if (entry.lockedUntil && entry.lockedUntil <= now) {
            delete loginAttempts[key];
            changed = true;
            continue;
        }
        if (entry.windowStart && now - entry.windowStart > RATE_LIMIT_WINDOW) {
            delete loginAttempts[key];
            changed = true;
            continue;
        }
        // 用户名维度的失败计数只在一个锁定周期内累计，避免陈旧失败次数永久累积。
        if (key.startsWith('user:') && !entry.lockedUntil) {
            const last = Number(entry.lastAttempt || entry.firstAttempt || 0);
            if (last > 0 && now - last > LOCKOUT_DURATION) {
                delete loginAttempts[key];
                changed = true;
            }
        }
    }

    if (changed) saveLoginAttempts();
}

function consumeRateLimit(key, maxAttempts) {
    cleanExpiredAttempts();
    const now = Date.now();

    const entry = loginAttempts[key];
    if (!entry || !entry.windowStart || now - entry.windowStart > RATE_LIMIT_WINDOW) {
        loginAttempts[key] = { count: 1, windowStart: now };
        saveLoginAttempts();
        return { allowed: true };
    }

    if (entry.count >= maxAttempts) {
        const remainingMs = Math.max(RATE_LIMIT_WINDOW - (now - entry.windowStart), 1000);
        return {
            allowed: false,
            remainingMs,
            message: `请求过于频繁，请 ${Math.ceil(remainingMs / 1000)} 秒后重试`
        };
    }

    entry.count++;
    saveLoginAttempts();
    return { allowed: true };
}

function checkRateLimit(ip) {
    return consumeRateLimit(`ip:${String(ip || 'unknown')}`, MAX_ATTEMPTS_PER_IP);
}

function checkPublicRateLimit(ip) {
    return consumeRateLimit(`pub:${String(ip || 'unknown')}`, MAX_PUBLIC_ATTEMPTS_PER_IP);
}

function checkAccountLockout(username) {
    cleanExpiredAttempts();

    const key = `user:${username}`;
    const now = Date.now();
    const entry = loginAttempts[key];

    if (entry && entry.lockedUntil) {
        if (entry.lockedUntil > now) {
            const remainingMs = entry.lockedUntil - now;
            return {
                locked: true,
                remainingMs,
                message: `账户已被锁定，请 ${Math.ceil(remainingMs / 60000)} 分钟后重试`
            };
        }
        delete loginAttempts[key];
        saveLoginAttempts();
    }

    return { locked: false };
}

function recordFailedAttempt(username) {
    const key = `user:${username}`;
    const now = Date.now();

    if (!loginAttempts[key]) {
        loginAttempts[key] = { count: 1, firstAttempt: now, lastAttempt: now };
    } else {
        loginAttempts[key].count++;
        loginAttempts[key].lastAttempt = now;
    }

    if (loginAttempts[key].count >= MAX_LOGIN_ATTEMPTS) {
        loginAttempts[key].lockedUntil = now + LOCKOUT_DURATION;
        saveLoginAttempts();
        return {
            locked: true,
            message: `登录失败次数过多，账户已被锁定 ${LOCKOUT_DURATION / 60000} 分钟`
        };
    }

    saveLoginAttempts();
    return {
        locked: false,
        remainingAttempts: Math.max(MAX_LOGIN_ATTEMPTS - loginAttempts[key].count, 0)
    };
}

function clearFailedAttempts(username) {
    const key = `user:${username}`;
    if (loginAttempts[key]) {
        delete loginAttempts[key];
        saveLoginAttempts();
    }
}

function clearIpAttempts(ip) {
    const key = `ip:${String(ip || 'unknown')}`;
    if (loginAttempts[key]) {
        delete loginAttempts[key];
        saveLoginAttempts();
    }
}

// ==================== 密码工具 ====================

function validatePasswordStrength(password) {
    const errors = [];
    const value = String(password || '');

    if (value.length < 6) errors.push('密码长度至少6位');
    if (value.length > 128) errors.push('密码长度不能超过128位');

    let complexity = 0;
    if (/[a-z]/.test(value)) complexity++;
    if (/[A-Z]/.test(value)) complexity++;
    if (/\d/.test(value)) complexity++;
    if (/[!@#$%^&*(),.?":{}|<>_\-+=[\]\\;'/`~]/.test(value)) complexity++;

    if (complexity < 2) errors.push('密码必须包含大写字母、小写字母、数字、特殊符号中的至少两种');

    const weakPasswords = ['password', '123456', 'qwerty', 'abc123', '111111', '000000'];
    if (weakPasswords.includes(value.toLowerCase())) {
        errors.push('密码过于简单，请使用更复杂的密码');
    }

    return { valid: errors.length === 0, errors };
}

function hashPassword(password, salt = null) {
    if (!salt) {
        salt = crypto.randomBytes(SALT_LENGTH).toString('hex');
    }
    const hash = crypto.pbkdf2Sync(String(password), salt, ITERATIONS, KEY_LENGTH, DIGEST).toString('hex');
    return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
    const value = String(stored || '');
    if (!value) return false;
    if (value.includes(':')) {
        const [salt, hash] = value.split(':');
        if (!salt || !hash) return false;
        const computed = crypto.pbkdf2Sync(String(password), salt, ITERATIONS, KEY_LENGTH, DIGEST).toString('hex');
        return safeEqualHex(hash, computed);
    }
    // 兼容旧版 SHA256
    const computed = crypto.createHash('sha256').update(String(password)).digest('hex');
    return safeEqualHex(value, computed);
}

function needsRehash(stored) {
    return !String(stored || '').includes(':');
}

// ==================== 卡密系统 ====================

const CARD_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CARD_CODE_LENGTH = 16;

const generateCardCode = () => {
    // 使用加密随机数，避免 Math.random 可预测；同时去掉 0/O/1/I/L 等易混字符。
    for (let attempt = 0; attempt < 200; attempt++) {
        let code = '';
        for (let i = 0; i < CARD_CODE_LENGTH; i++) {
            code += CARD_CODE_ALPHABET.charAt(crypto.randomInt(CARD_CODE_ALPHABET.length));
        }
        if (!cards.some(card => card && card.code === code)) return code;
    }
    throw new Error('生成卡密失败，请重试');
};

function normalizeDurationUnit(unit) {
    return unit === 'hour' ? 'hour' : 'day';
}

function toPositiveNumber(value, fallback = 1) {
    const num = Number(value);
    return Number.isFinite(num) && num > 0 ? num : fallback;
}

function getQuotaValue(card) {
    const num = Number(card?.value ?? card?.days);
    if (!Number.isFinite(num) || num <= 0) return 1;
    return Math.max(Math.floor(num), 1);
}

function normalizeTimeDuration(input = {}) {
    const isPermanent = input.isPermanent === true
        || Number(input.durationValue) === -1
        || Number(input.days) === -1;

    if (isPermanent) {
        return {
            days: -1,
            durationValue: -1,
            durationUnit: 'day',
            durationMs: null,
            isPermanent: true
        };
    }

    if (Number.isFinite(Number(input.durationMs)) && Number(input.durationMs) > 0) {
        const durationMs = Number(input.durationMs);
        const durationUnit = normalizeDurationUnit(input.durationUnit);
        const durationValue = Number.isFinite(Number(input.durationValue)) && Number(input.durationValue) > 0
            ? Number(input.durationValue)
            : durationMs / (durationUnit === 'hour' ? HOUR_MS : DAY_MS);
        return {
            days: durationMs / DAY_MS,
            durationValue,
            durationUnit,
            durationMs,
            isPermanent: false
        };
    }

    const durationUnit = input.durationUnit ? normalizeDurationUnit(input.durationUnit) : 'day';
    const rawValue = input.durationValue !== undefined ? input.durationValue : input.days;
    const rawNumber = Number(rawValue);
    const durationValue = input.allowZero === true && Number.isFinite(rawNumber) && rawNumber >= 0
        ? rawNumber
        : toPositiveNumber(rawValue, 1);
    const durationMs = durationUnit === 'hour' ? durationValue * HOUR_MS : durationValue * DAY_MS;

    return {
        days: durationMs / DAY_MS,
        durationValue,
        durationUnit,
        durationMs,
        isPermanent: false
    };
}

function assignDurationFields(target, duration) {
    target.days = duration.days;
    target.durationValue = duration.durationValue;
    target.durationUnit = duration.durationUnit;
    target.durationMs = duration.durationMs;
    target.isPermanent = duration.isPermanent;
}

function normalizeCardForResponse(card) {
    if (!card || card.type === 'quota') return card;
    const duration = normalizeTimeDuration(card);
    return { ...card, ...duration };
}

function normalizeCardRecord(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const code = normalizeCardCode(raw.code);
    if (!code) return null;

    const type = raw.type === 'quota' ? 'quota' : 'time';
    const card = {
        ...raw,
        code,
        description: String(raw.description || '').trim(),
        type,
        enabled: raw.enabled !== false,
        usedBy: raw.usedBy ? String(raw.usedBy) : null,
        usedAt: raw.usedAt ? (Number(raw.usedAt) || null) : null,
        createdAt: Number(raw.createdAt) || Date.now()
    };

    if (type === 'quota') {
        const value = getQuotaValue(raw);
        card.days = value;
        card.value = value;
    } else {
        assignDurationFields(card, normalizeTimeDuration(raw));
    }
    return card;
}

function normalizeUserCard(raw) {
    if (!raw || typeof raw !== 'object') return undefined;
    const card = { ...raw };
    const permanent = raw.isPermanent === true
        || Number(raw.days) === -1
        || Number(raw.durationValue) === -1
        || raw.expiresAt === null
        || raw.expiresAt === undefined;
    if (permanent) {
        card.days = -1;
        card.durationValue = -1;
        card.durationUnit = 'day';
        card.durationMs = null;
        card.isPermanent = true;
        card.expiresAt = null;
    } else {
        const expiresAt = Number(raw.expiresAt);
        if (Number.isFinite(expiresAt)) {
            card.expiresAt = expiresAt;
        } else {
            card.expiresAt = null;
        }
        const duration = normalizeTimeDuration({ ...raw, allowZero: true });
        if (Number.isFinite(Number(raw.durationMs)) || Number.isFinite(Number(raw.durationValue)) || Number.isFinite(Number(raw.days))) {
            assignDurationFields(card, duration);
            card.isPermanent = false;
        }
    }
    card.code = String(raw.code || '');
    card.description = String(raw.description || '');
    card.enabled = raw.enabled !== false;
    return card;
}

let users = [];
let cards = [];

function showCardDuration(card) {
    return normalizeCardForResponse(card);
}

function loadUsers() {
    ensureDataDir();
    usersLoadFailed = false;
    try {
        if (fs.existsSync(USERS_FILE)) {
            const data = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
            const list = Array.isArray(data?.users) ? data.users : [];
            users = list.map(normalizeUserRecord).filter(Boolean);
        } else {
            users = [];
        }
    } catch (err) {
        console.error('加载用户数据失败:', err.message);
        usersLoadFailed = true;
        users = [];
    }
}

function normalizeUserRecord(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const username = normalizeUsername(raw.username);
    const password = String(raw.password || '');
    if (!username || !password) return null;
    const role = raw.role === 'admin' || raw.role === 'super_admin' ? (raw.role === 'super_admin' ? 'super_admin' : 'admin') : 'user';
    const limit = Number.parseInt(String(raw.accountLimit), 10);
    const user = {
        ...raw,
        username,
        password,
        role,
        accountLimit: Number.isFinite(limit) && limit >= 0 ? Math.min(limit, MAX_ACCOUNT_LIMIT) : DEFAULT_ACCOUNT_LIMIT,
        createdAt: Number(raw.createdAt) || Date.now()
    };
    if (raw.card && typeof raw.card === 'object') {
        user.card = normalizeUserCard(raw.card);
    } else if (raw.card === undefined) {
        delete user.card;
    }
    if (raw.cardCode) user.cardCode = String(raw.cardCode);
    if (raw.mustChangePassword === true) user.mustChangePassword = true;
    else delete user.mustChangePassword;
    delete user.passwordHash;
    return user;
}

function saveUsers() {
    if (usersLoadFailed) {
        throw new Error('用户数据文件读取失败，为避免覆盖已损坏的数据已停止写入');
    }
    try {
        writeJsonFile(USERS_FILE, { users });
    } catch (err) {
        console.error('保存用户数据失败:', err.message);
        throw err;
    }
}

function loadCards() {
    ensureDataDir();
    cardsLoadFailed = false;
    try {
        if (fs.existsSync(CARDS_FILE)) {
            const data = JSON.parse(fs.readFileSync(CARDS_FILE, 'utf8'));
            const list = Array.isArray(data?.cards) ? data.cards : [];
            cards = list.map(normalizeCardRecord).filter(Boolean);
        } else {
            cards = [];
        }
    } catch (err) {
        console.error('加载卡密数据失败:', err.message);
        cardsLoadFailed = true;
        cards = [];
    }
}

function saveCards() {
    if (cardsLoadFailed) {
        throw new Error('卡密数据文件读取失败，为避免覆盖已损坏的数据已停止写入');
    }
    try {
        writeJsonFile(CARDS_FILE, { cards });
    } catch (err) {
        console.error('保存卡密数据失败:', err.message);
        throw err;
    }
}

// ==================== 管理员初始化 ====================

function readLegacyAdmin() {
    try {
        if (!fs.existsSync(LEGACY_ADMIN_FILE)) return null;
        const data = JSON.parse(fs.readFileSync(LEGACY_ADMIN_FILE, 'utf8'));
        const admin = data && typeof data === 'object' && data.admin && typeof data.admin === 'object'
            ? data.admin
            : data;
        if (!admin || typeof admin !== 'object') return null;
        const username = normalizeUsername(admin.username) || 'admin';
        const password = String(admin.password || '');
        if (!password) return null;
        return {
            username,
            password,
            createdAt: Number(admin.createdAt) || Date.now(),
            mustChangePassword: admin.mustChangePassword === true
        };
    } catch {
        return null;
    }
}

function initConfiguredAdmin() {
    loadUsers();
    if (usersLoadFailed) {
        console.error('[用户系统] users.json 读取失败，跳过管理员初始化以避免覆盖数据');
        return;
    }
    if (users.some(user => user.role === 'admin' || user.role === 'super_admin')) return;

    const legacy = readLegacyAdmin();
    const envUsername = normalizeUsername(process.env.FARM_ADMIN_USERNAME);
    const envPassword = String(process.env.FARM_ADMIN_PASSWORD || process.env.ADMIN_PASSWORD || '');
    const envErrors = [];
    if (envUsername || envPassword) {
        if (!envUsername || !USERNAME_RE.test(envUsername)) {
            envErrors.push('FARM_ADMIN_USERNAME：用户名需为3-32位英文字母、数字或下划线');
        }
        if (!envPassword) {
            envErrors.push('FARM_ADMIN_PASSWORD：缺少管理员密码');
        } else {
            const passwordResult = validatePasswordStrength(envPassword);
            if (!passwordResult.valid) {
                envErrors.push(`${process.env.FARM_ADMIN_PASSWORD ? 'FARM_ADMIN_PASSWORD' : 'ADMIN_PASSWORD'}：${passwordResult.errors.join('；')}`);
            }
        }
    }
    if (envErrors.length > 0) {
        console.warn(`[用户系统] 管理员初始化配置不符合要求，已忽略环境变量：${envErrors.join('；')}`);
    }

    let record;
    if (legacy) {
        record = {
            username: legacy.username,
            password: legacy.password,
            role: 'admin',
            accountLimit: DEFAULT_ACCOUNT_LIMIT,
            createdAt: legacy.createdAt,
            ...(legacy.mustChangePassword ? { mustChangePassword: true } : {})
        };
        console.log(`[用户系统] 已从 admin.json 迁移管理员账号 ${record.username}`);
    } else if (envUsername && envPassword && envErrors.length === 0) {
        record = {
            username: envUsername,
            password: hashPassword(envPassword),
            role: 'admin',
            accountLimit: DEFAULT_ACCOUNT_LIMIT,
            createdAt: Date.now()
        };
        console.log('[用户系统] 已从本地环境变量安全初始化管理员');
    } else {
        record = {
            username: 'admin',
            password: hashPassword('admin'),
            role: 'admin',
            accountLimit: DEFAULT_ACCOUNT_LIMIT,
            createdAt: Date.now(),
            mustChangePassword: true
        };
        console.warn('[用户系统] 未配置管理员环境变量，已创建默认管理员 admin/admin，请首次登录后立即修改密码');
    }

    const existing = users.find(user => user.username === record.username);
    if (existing) {
        existing.role = 'admin';
        existing.password = record.password;
        if (existing.accountLimit === undefined) existing.accountLimit = DEFAULT_ACCOUNT_LIMIT;
        if (record.mustChangePassword) existing.mustChangePassword = true;
        else delete existing.mustChangePassword;
    } else {
        users.push(record);
    }
    try {
        saveUsers();
    } catch (err) {
        console.error(`[用户系统] 管理员初始化数据写入失败: ${err.message}`);
    }
}

initConfiguredAdmin();

// ==================== 用户验证 ====================

function isCardExpired(card) {
    if (!card) return true;
    if (card.isPermanent === true || Number(card.days) === -1 || Number(card.durationValue) === -1 || card.expiresAt === null) {
        return false;
    }
    const expiresAt = Number(card.expiresAt);
    return Number.isFinite(expiresAt) && expiresAt < Date.now();
}

function isUserBannedState(user) {
    return !!(user && user.role !== 'admin' && user.role !== 'super_admin' && user.card && user.card.enabled === false);
}

function isUserExpiredState(user) {
    if (!user || user.role === 'admin' || user.role === 'super_admin') return false;
    if (!user.card) return true;
    if (user.card.enabled === false) return false;
    return isCardExpired(user.card);
}

function validateUser(username, password, ip = 'unknown') {
    username = normalizeUsername(username);
    loadUsers();
    loadLoginAttempts();

    if (usersLoadFailed) {
        return { error: 'invalid_credentials', message: '用户数据暂不可用，请稍后重试' };
    }

    // IP 频率限制
    const rateLimit = checkRateLimit(ip);
    if (!rateLimit.allowed) {
        return { error: 'rate_limit', message: rateLimit.message, remainingMs: rateLimit.remainingMs };
    }

    // 账户锁定检查
    const lockout = checkAccountLockout(username);
    if (lockout.locked) {
        return { error: 'locked', message: lockout.message, remainingMs: lockout.remainingMs };
    }

    // 查找用户
    const user = users.find(u => u.username === username);
    if (!user) {
        recordFailedAttempt(username);
        return { error: 'invalid_credentials', message: '用户名或密码错误' };
    }

    // 验证密码
    if (!verifyPassword(password, user.password)) {
        const result = recordFailedAttempt(username);
        if (result.locked) {
            return { error: 'locked', message: result.message };
        }
        return {
            error: 'invalid_credentials',
            message: `用户名或密码错误，剩余尝试次数: ${result.remainingAttempts}`
        };
    }

    clearFailedAttempts(username);
    clearIpAttempts(ip);

    // 升级旧版密码哈希
    if (needsRehash(user.password)) {
        user.password = hashPassword(password);
        saveUsers();
        console.log(`[安全] 用户 ${username} 密码已升级为新哈希算法`);
    }

    return {
        username: user.username,
        role: user.role,
        cardCode: user.cardCode || null,
        card: user.card ? showCardDuration(user.card) : null,
        accountLimit: user.accountLimit || DEFAULT_ACCOUNT_LIMIT,
        mustChangePassword: user.mustChangePassword === true
    };
}

// ==================== 用户注册 ====================

function registerUser(username, password, cardCode) {
    username = normalizeUsername(username);
    cardCode = normalizeCardCode(cardCode);
    loadUsers();
    loadCards();

    if (usersLoadFailed || cardsLoadFailed) {
        return { ok: false, error: '数据文件暂不可用，请稍后重试' };
    }

    if (!username || username.length < 3 || username.length > 32) {
        return { ok: false, error: '用户名长度需在3-32位之间' };
    }
    if (!/^\w+$/.test(username)) {
        return { ok: false, error: '用户名只能包含字母、数字和下划线' };
    }
    if (users.some(u => u.username === username)) {
        return { ok: false, error: '用户名已存在' };
    }

    const pwdResult = validatePasswordStrength(password);
    if (!pwdResult.valid) return { ok: false, error: pwdResult.errors.join('；') };

    const card = cards.find(c => c.code === cardCode);
    if (!card) return { ok: false, error: '卡密不存在' };
    if (!card.enabled) return { ok: false, error: '卡密已被禁用' };
    if (card.usedBy) return { ok: false, error: '卡密已被使用' };

    const cardType = card.type || 'time';
    if (cardType === 'quota') {
        return { ok: false, error: '注册只能使用时间卡密，额度卡密请登录后在续费中使用' };
    }

    const now = Date.now();
    const duration = normalizeTimeDuration(card);
    if (!duration.isPermanent && !(duration.durationMs > 0)) {
        return { ok: false, error: '卡密时长无效' };
    }

    const cardRecord = {
        code: card.code,
        description: card.description,
        expiresAt: duration.isPermanent ? null : now + duration.durationMs,
        enabled: true
    };
    assignDurationFields(cardRecord, duration);

    const newUser = {
        username,
        password: hashPassword(password),
        role: 'user',
        cardCode,
        card: cardRecord,
        accountLimit: DEFAULT_ACCOUNT_LIMIT,
        createdAt: now
    };

    users.push(newUser);
    card.usedBy = username;
    card.usedAt = now;
    try {
        saveUsers();
        saveCards();
    } catch (err) {
        users.pop();
        card.usedBy = null;
        card.usedAt = null;
        return { ok: false, error: '保存数据失败，请检查磁盘权限后重试' };
    }
    clearFailedAttempts(username);

    return {
        ok: true,
        user: {
            username: newUser.username,
            role: newUser.role,
            card: showCardDuration(newUser.card),
            accountLimit: newUser.accountLimit
        }
    };
}

// ==================== 用户续费 ====================

function renewUser(username, cardCode) {
    username = normalizeUsername(username);
    cardCode = normalizeCardCode(cardCode);
    loadUsers();
    loadCards();

    if (usersLoadFailed || cardsLoadFailed) {
        return { ok: false, error: '数据文件暂不可用，请稍后重试' };
    }

    const user = users.find(u => u.username === username);
    if (!user) return { ok: false, error: '用户不存在' };
    if (user.role === 'admin' || user.role === 'super_admin') {
        return { ok: false, error: '管理员账号无需续费' };
    }
    if (user.card && user.card.enabled === false) {
        return { ok: false, error: '账号已被封禁，请联系管理员' };
    }

    const card = cards.find(c => c.code === cardCode);
    if (!card) return { ok: false, error: '卡密不存在' };
    if (!card.enabled) return { ok: false, error: '卡密已被禁用' };
    if (card.usedBy) return { ok: false, error: '卡密已被使用' };

    const now = Date.now();
    const cardType = card.type || 'time';

    if (cardType === 'quota') {
        const current = Number.isFinite(Number(user.accountLimit)) && Number(user.accountLimit) >= 0
            ? Math.floor(Number(user.accountLimit))
            : DEFAULT_ACCOUNT_LIMIT;
        const increment = getQuotaValue(card);
        user.accountLimit = Math.min(current + increment, MAX_ACCOUNT_LIMIT);
    } else {
        const duration = normalizeTimeDuration(card);
        if (!duration.isPermanent && !(duration.durationMs > 0)) {
            return { ok: false, error: '卡密时长无效' };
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
        const prevDuration = normalizeTimeDuration({ ...user.card, allowZero: true });
        const prevPermanent = user.card.isPermanent === true
            || Number(user.card.days) === -1
            || Number(user.card.durationValue) === -1
            || user.card.expiresAt === null;

        if (prevPermanent) {
            return { ok: false, error: '账号已是永久有效，无需使用时间卡密续费' };
        }

        user.card.code = card.code;
        user.card.description = card.description;
        user.card.enabled = true;

        if (duration.isPermanent) {
            assignDurationFields(user.card, duration);
            user.card.expiresAt = null;
        } else {
            const prevMs = Number.isFinite(Number(prevDuration.durationMs)) && Number(prevDuration.durationMs) > 0
                ? Number(prevDuration.durationMs)
                : 0;
            const totalMs = prevMs + duration.durationMs;
            const totalDuration = normalizeTimeDuration({
                durationMs: totalMs,
                durationUnit: totalMs % DAY_MS === 0 ? 'day' : 'hour'
            });
            assignDurationFields(user.card, totalDuration);

            const prevExpiresAt = Number(user.card.expiresAt);
            if (Number.isFinite(prevExpiresAt) && prevExpiresAt > now) {
                user.card.expiresAt = prevExpiresAt + duration.durationMs;
            } else {
                user.card.expiresAt = now + duration.durationMs;
            }
        }
    }

    card.usedBy = username;
    card.usedAt = now;
    try {
        saveUsers();
        saveCards();
    } catch (err) {
        return { ok: false, error: '保存数据失败，请检查磁盘权限后重试' };
    }

    return {
        ok: true,
        card: user.card ? showCardDuration(user.card) : null,
        accountLimit: user.accountLimit || DEFAULT_ACCOUNT_LIMIT,
        cardType
    };
}

// ==================== 用户管理 ====================

function toPublicUser(user) {
    return {
        username: user.username,
        role: user.role,
        card: user.card ? showCardDuration(user.card) : null,
        accountLimit: user.accountLimit || DEFAULT_ACCOUNT_LIMIT,
        createdAt: user.createdAt,
        mustChangePassword: user.mustChangePassword === true
    };
}

function getAllUsers() {
    loadUsers();
    return users
        .filter(user => user.role !== 'super_admin')
        .map(toPublicUser);
}

function getAllUsersWithPassword() {
    // 不向任何接口返回密码哈希，保留方法名仅为兼容旧调用。
    return getAllUsers();
}

function getUserAuthState(username) {
    loadUsers();
    const user = users.find(u => u.username === normalizeUsername(username));
    if (!user) return null;
    return {
        username: user.username,
        role: user.role,
        card: user.card ? showCardDuration(user.card) : null,
        accountLimit: user.accountLimit || DEFAULT_ACCOUNT_LIMIT,
        mustChangePassword: user.mustChangePassword === true
    };
}

function getUserRole(username) {
    loadUsers();
    const user = users.find(u => u.username === normalizeUsername(username));
    return user ? user.role : null;
}

function applyPermanentCard(user, permanent) {
    if (!user.card) {
        user.card = {
            code: '',
            description: '',
            enabled: true,
            expiresAt: null
        };
    }
    if (permanent) {
        user.card.expiresAt = null;
        assignDurationFields(user.card, normalizeTimeDuration({ isPermanent: true }));
    }
}

function applyExpiryTimestamp(user, expiresAt) {
    if (!user.card) {
        user.card = {
            code: '',
            description: '',
            enabled: true,
            expiresAt: null
        };
    }
    const expires = Number(expiresAt);
    user.card.expiresAt = expires;
    const remaining = expires - Date.now();
    const duration = remaining > 0
        ? normalizeTimeDuration({
            durationMs: remaining,
            durationUnit: remaining % DAY_MS === 0 ? 'day' : 'hour'
        })
        : { days: 0, durationValue: 0, durationUnit: 'day', durationMs: 0, isPermanent: false };
    assignDurationFields(user.card, duration);
}

function updateUser(username, updates) {
    username = normalizeUsername(username);
    loadUsers();
    const user = users.find(u => u.username === username);
    if (!user) return null;

    const patch = updates && typeof updates === 'object' ? updates : {};

    if (patch.expiresAt !== undefined) {
        if (patch.expiresAt === null) {
            applyPermanentCard(user, true);
        } else {
            const expiresAt = Number(patch.expiresAt);
            if (!Number.isFinite(expiresAt) || expiresAt <= 0) {
                throw new Error('无效的到期时间');
            }
            applyExpiryTimestamp(user, Math.floor(expiresAt));
        }
    }
    if (patch.enabled !== undefined) {
        if (typeof patch.enabled !== 'boolean') {
            throw new Error('enabled 必须为布尔值');
        }
        if (!user.card) {
            user.card = { code: '', description: '', days: -1, expiresAt: null, enabled: true };
            applyPermanentCard(user, true);
        }
        user.card.enabled = patch.enabled;
    }

    saveUsers();
    return toPublicUser(user);
}

function editUser(username, updates) {
    username = normalizeUsername(username);
    loadUsers();
    const user = users.find(u => u.username === username);
    if (!user) return { ok: false, error: '用户不存在' };

    const patch = updates && typeof updates === 'object' ? updates : {};
    const nextUsername = patch.newUsername !== undefined ? normalizeUsername(patch.newUsername) : '';
    const password = patch.password !== undefined ? String(patch.password || '') : '';
    let nextLimit;
    let nextExpiryMode = null; // 'permanent' | 'timestamp' | null
    let nextExpiresAt = null;

    // 先完成全部校验，避免校验失败时留下半修改状态。
    if (nextUsername && nextUsername !== username) {
        if (!USERNAME_RE.test(nextUsername)) {
            return { ok: false, error: '用户名只能包含字母、数字和下划线，长度3-32位' };
        }
        if (users.some(u => u.username === nextUsername)) {
            return { ok: false, error: '用户名已存在' };
        }
    }
    if (password) {
        const pwdResult = validatePasswordStrength(password);
        if (!pwdResult.valid) return { ok: false, error: pwdResult.errors.join('；') };
    }
    if (patch.accountLimit !== undefined) {
        const parsed = Number(patch.accountLimit);
        if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 1 || parsed > MAX_ACCOUNT_LIMIT) {
            return { ok: false, error: `账号额度必须为 1-${MAX_ACCOUNT_LIMIT} 的整数` };
        }
        nextLimit = parsed;
    }
    if (patch.isPermanent === true) {
        nextExpiryMode = 'permanent';
    } else if (patch.expiresAt !== undefined) {
        if (patch.expiresAt === null || patch.expiresAt === '') {
            nextExpiryMode = 'permanent';
        } else {
            const parsed = Number(patch.expiresAt);
            if (!Number.isFinite(parsed) || parsed <= 0) {
                return { ok: false, error: '无效的到期时间' };
            }
            nextExpiryMode = 'timestamp';
            nextExpiresAt = Math.floor(parsed);
        }
    }

    // 应用修改
    if (nextUsername && nextUsername !== username) {
        const oldUsername = user.username;
        user.username = nextUsername;
        loadCards();
        let cardsChanged = false;
        for (const card of cards) {
            if (card.usedBy === oldUsername) {
                card.usedBy = nextUsername;
                cardsChanged = true;
            }
        }
        if (cardsChanged) {
            try { saveCards(); } catch (err) { console.error('更新卡密归属失败:', err.message); }
        }
    }
    if (password) {
        user.password = hashPassword(password);
        delete user.mustChangePassword;
    }
    if (nextLimit !== undefined) user.accountLimit = nextLimit;
    if (nextExpiryMode === 'permanent') {
        applyPermanentCard(user, true);
    } else if (nextExpiryMode === 'timestamp') {
        applyExpiryTimestamp(user, nextExpiresAt);
    }

    saveUsers();
    return { ok: true, user: toPublicUser(user) };
}

// ==================== 卡密管理 ====================

function getAllCards() {
    loadCards();
    return cards.map(card => showCardDuration(card));
}

function validateDescription(description) {
    const value = String(description ?? '').trim();
    if (!value) throw new Error('请输入卡密描述');
    if (value.length > 120) throw new Error('卡密描述不能超过120个字符');
    return value;
}

function createCard(description, days, type = 'time', options = {}) {
    loadCards();
    const cardType = type === 'quota' ? 'quota' : 'time';
    const desc = validateDescription(description);
    const card = {
        code: generateCardCode(),
        description: desc,
        type: cardType,
        enabled: true,
        usedBy: null,
        usedAt: null,
        createdAt: Date.now()
    };
    if (cardType === 'quota') {
        const value = getQuotaValue({ value: options.value ?? days, days });
        card.days = value;
        card.value = value;
    } else {
        const duration = normalizeTimeDuration({ ...options, days });
        if (!duration.isPermanent && !(duration.durationMs > 0)) {
            throw new Error('时间卡时长必须大于 0，永久卡请使用 -1');
        }
        assignDurationFields(card, duration);
    }
    cards.push(card);
    saveCards();
    return showCardDuration({ ...card });
}

function createCardsBatch(description, days, count, type = 'time', options = {}) {
    loadCards();
    const cardType = type === 'quota' ? 'quota' : 'time';
    const desc = validateDescription(description);
    const countNum = Number.parseInt(String(count), 10);
    if (!Number.isFinite(countNum) || countNum < 1 || countNum > 100) {
        throw new Error('批量数量必须在 1-100 之间');
    }
    const quotaValue = cardType === 'quota' ? getQuotaValue({ value: options.value ?? days, days }) : 0;
    const duration = cardType === 'time' ? normalizeTimeDuration({ ...options, days }) : null;
    if (cardType === 'time' && !duration.isPermanent && !(duration.durationMs > 0)) {
        throw new Error('时间卡时长必须大于 0，永久卡请使用 -1');
    }

    const created = [];
    const now = Date.now();
    for (let i = 0; i < countNum; i++) {
        const card = {
            code: generateCardCode(),
            description: desc,
            type: cardType,
            enabled: true,
            usedBy: null,
            usedAt: null,
            createdAt: now
        };
        if (cardType === 'quota') {
            card.days = quotaValue;
            card.value = quotaValue;
        } else {
            assignDurationFields(card, duration);
        }
        cards.push(card);
        created.push(showCardDuration({ ...card }));
    }

    saveCards();
    return created;
}

function updateCard(code, updates) {
    loadCards();
    code = normalizeCardCode(code);
    const card = cards.find(c => c.code === code);
    if (!card) return null;

    const patch = updates && typeof updates === 'object' ? updates : {};
    if (patch.description !== undefined) {
        const desc = String(patch.description ?? '').trim();
        if (!desc) throw new Error('卡密描述不能为空');
        if (desc.length > 120) throw new Error('卡密描述不能超过120个字符');
        card.description = desc;
    }
    if (patch.enabled !== undefined) {
        if (typeof patch.enabled !== 'boolean') throw new Error('enabled 必须为布尔值');
        card.enabled = patch.enabled;
    }

    saveCards();
    return showCardDuration({ ...card });
}

function deleteCard(code) {
    loadCards();
    code = normalizeCardCode(code);
    const idx = cards.findIndex(c => c.code === code);
    if (idx === -1) return false;

    cards.splice(idx, 1);
    saveCards();
    return true;
}

function deleteCardsBatch(codes) {
    loadCards();
    if (!Array.isArray(codes) || codes.length === 0) {
        return { ok: false, error: '请提供要删除的卡密列表' };
    }

    const wanted = new Set(codes.map(normalizeCardCode).filter(Boolean));
    if (wanted.size === 0) {
        return { ok: false, error: '请提供要删除的卡密列表' };
    }
    const before = cards.length;
    const missing = new Set(wanted);
    cards = cards.filter((card) => {
        if (wanted.has(card.code)) {
            missing.delete(card.code);
            return false;
        }
        return true;
    });
    const deletedCount = before - cards.length;
    const notFoundCodes = [...missing];

    saveCards();
    return {
        ok: true,
        deletedCount,
        notFoundCount: notFoundCodes.length,
        notFoundCodes: notFoundCodes.length > 0 ? notFoundCodes : undefined
    };
}

function deleteUser(username, force = false) {
    username = normalizeUsername(username);
    loadUsers();
    const idx = users.findIndex(u => u.username === username);
    if (idx === -1) return { ok: false, error: '用户不存在' };
    const target = users[idx];
    if (!force && (target.role === 'admin' || target.role === 'super_admin')) {
        return { ok: false, error: '不能删除管理员账号' };
    }

    users.splice(idx, 1);
    saveUsers();
    return { ok: true, role: target.role };
}

function changePassword(username, currentPassword, newPassword) {
    username = normalizeUsername(username);
    loadUsers();
    const user = users.find(u => u.username === username);
    if (!user) return { ok: false, error: '用户不存在' };

    if (!verifyPassword(currentPassword, user.password)) {
        return { ok: false, error: '当前密码错误' };
    }

    const pwdResult = validatePasswordStrength(newPassword);
    if (!pwdResult.valid) return { ok: false, error: pwdResult.errors.join('；') };

    user.password = hashPassword(newPassword);
    if (user.mustChangePassword) delete user.mustChangePassword;
    clearFailedAttempts(username);
    saveUsers();

    return { ok: true, message: '密码修改成功' };
}

// ==================== 用户个性化配置 ====================

function getUserOfflineReminder(username) {
    loadUsers();
    const user = users.find(u => u.username === normalizeUsername(username));
    if (!user || !user.offlineReminder || typeof user.offlineReminder !== 'object') return null;
    return { ...user.offlineReminder };
}

function setUserOfflineReminder(username, config) {
    loadUsers();
    const user = users.find(u => u.username === normalizeUsername(username));
    if (!user) return null;
    user.offlineReminder = config && typeof config === 'object' && !Array.isArray(config)
        ? { ...config }
        : {};
    saveUsers();
    return { ...user.offlineReminder };
}

function getUserAccountLimit(username) {
    loadUsers();
    const user = users.find(u => u.username === normalizeUsername(username));
    if (!user) return DEFAULT_ACCOUNT_LIMIT;
    return user.accountLimit === undefined ? DEFAULT_ACCOUNT_LIMIT : user.accountLimit;
}

function canAddAccount(username, currentCount = 0) {
    loadUsers();
    const user = users.find(u => u.username === normalizeUsername(username));
    if (!user) return { canAdd: false, current: currentCount, limit: DEFAULT_ACCOUNT_LIMIT };
    if (user.role === 'admin' || user.role === 'super_admin') {
        return { canAdd: true, current: currentCount, limit: -1 };
    }
    const limit = user.accountLimit === undefined ? DEFAULT_ACCOUNT_LIMIT : user.accountLimit;
    return { canAdd: currentCount < limit, current: currentCount, limit };
}

// ==================== 卡密领取系统 ====================

function loadCardClaimRecords() {
    ensureDataDir();
    try {
        if (fs.existsSync(CARD_CLAIM_FILE)) {
            const data = JSON.parse(fs.readFileSync(CARD_CLAIM_FILE, 'utf8'));
            cardClaimEnabled = data?.enabled === true;
            cardClaimRecords = Array.isArray(data?.records)
                ? data.records.filter(record => record && typeof record === 'object' && record.uaHash && record.claimTime)
                : [];
        } else {
            cardClaimEnabled = false;
            cardClaimRecords = [];
            saveCardClaimRecords();
        }
    } catch {
        cardClaimEnabled = false;
        cardClaimRecords = [];
    }
}

function saveCardClaimRecords() {
    try {
        writeJsonFile(CARD_CLAIM_FILE, {
            enabled: cardClaimEnabled,
            records: cardClaimRecords
        });
    } catch (err) {
        console.error('保存卡密领取记录失败:', err.message);
    }
}

function getCardClaimStatus() {
    loadCardClaimRecords();
    return { enabled: cardClaimEnabled };
}

function getAvailableTimeCardCount() {
    loadCards();
    return cards.filter(card =>
        card.type === 'time' && !card.usedBy && card.enabled
    ).length;
}

function setCardClaimStatus(enabled) {
    loadCardClaimRecords();
    cardClaimEnabled = !!enabled;
    saveCardClaimRecords();
    return { enabled: cardClaimEnabled };
}

function buildClaimFingerprint(ua, ip) {
    // 仅按 User-Agent 会把所有同版本浏览器当成同一个人；IP + UA 才具备基本区分度。
    const key = `${String(ip || 'unknown')}|${String(ua || 'unknown')}`;
    return crypto.createHash('sha256').update(key).digest('hex');
}

function pruneClaimRecords(now = Date.now()) {
    const before = cardClaimRecords.length;
    cardClaimRecords = cardClaimRecords.filter(record => now - Number(record.claimTime) < CARD_CLAIM_RECORD_TTL_MS);
    if (cardClaimRecords.length !== before) saveCardClaimRecords();
}

function checkUAClaimLimit(ua, ip = '') {
    loadCardClaimRecords();
    const now = Date.now();
    const fingerprint = buildClaimFingerprint(ua, ip);
    const record = cardClaimRecords.find(r => r.uaHash === fingerprint);

    if (record) {
        const elapsed = now - Number(record.claimTime);
        if (elapsed < CARD_CLAIM_COOLDOWN_MS) {
            return {
                allowed: false,
                remainingMs: CARD_CLAIM_COOLDOWN_MS - elapsed,
                message: '您已经在24小时内领取过一次卡密了！'
            };
        }
    }

    return { allowed: true };
}

function claimCardByUA(ua, username = null, ip = '') {
    loadCards();
    loadCardClaimRecords();
    pruneClaimRecords();

    if (!cardClaimEnabled) {
        return { ok: false, error: '卡密领取功能未开启' };
    }

    const limit = checkUAClaimLimit(ua, ip);
    if (!limit.allowed) {
        return { ok: false, error: limit.message, remainingMs: limit.remainingMs };
    }

    const availableCards = cards.filter(c =>
        c.type === 'time' && !c.usedBy && c.enabled
    );

    if (availableCards.length === 0) {
        return { ok: false, error: '卡密库存不足，请联系管理员！' };
    }

    const randomIdx = crypto.randomInt(availableCards.length);
    const selectedCard = normalizeCardForResponse(availableCards[randomIdx]);

    const uaHash = buildClaimFingerprint(ua, ip);
    cardClaimRecords.push({
        uaHash,
        claimTime: Date.now(),
        cardCode: selectedCard.code,
        username: username ? normalizeUsername(username) : null,
        ip: String(ip || '')
    });
    if (cardClaimRecords.length > 5000) {
        cardClaimRecords = cardClaimRecords.slice(-5000);
    }
    saveCardClaimRecords();

    return {
        ok: true,
        cardCode: selectedCard.code,
        days: selectedCard.days,
        durationValue: selectedCard.durationValue,
        durationUnit: selectedCard.durationUnit,
        durationMs: selectedCard.durationMs,
        isPermanent: selectedCard.isPermanent === true,
        description: selectedCard.description,
        type: selectedCard.type
    };
}

function getCardClaimRecords() {
    loadCardClaimRecords();
    pruneClaimRecords();
    return cardClaimRecords.slice();
}

function clearExpiredClaimRecords() {
    loadCardClaimRecords();
    const before = cardClaimRecords.length;
    pruneClaimRecords();
    return { cleared: before - cardClaimRecords.length };
}

// ==================== 超级管理员 / 清理 ====================

function isSuperAdmin(username) {
    loadUsers();
    return users.some(user => user.username === normalizeUsername(username) && user.role === 'super_admin');
}

function clearExpiredUsers() {
    loadUsers();
    const now = Date.now();
    const toDelete = [];
    const keep = [];

    for (const user of users) {
        if (user.role === 'admin' || user.role === 'super_admin') {
            keep.push(user);
            continue;
        }
        if (user.card && user.card.expiresAt !== null && Number.isFinite(Number(user.card.expiresAt)) && Number(user.card.expiresAt) < now) {
            toDelete.push(user.username);
        } else {
            keep.push(user);
        }
    }

    if (toDelete.length > 0) {
        users = keep;
        saveUsers();
    }

    return { ok: true, deletedCount: toDelete.length, deletedUsers: toDelete };
}

function getUserCount() {
    loadUsers();
    return users.filter(user => user.role !== 'super_admin').length;
}

// ==================== 密码重置（通过卡密） ====================

function verifyCardOwnership(username, cardCode) {
    username = normalizeUsername(username);
    cardCode = normalizeCardCode(cardCode);
    loadUsers();
    loadCards();

    if (!username || !cardCode) {
        return { ok: false, error: '请提供用户名和卡密' };
    }

    const user = users.find(u => u.username === username);
    const card = cards.find(c => c.code === cardCode);
    if (!user || !card) return { ok: false, error: '用户名或卡密错误' };

    const ownsCard = card.usedBy === username
        || user.cardCode === cardCode
        || (user.card && user.card.code === cardCode);
    if (!ownsCard) {
        return { ok: false, error: '用户名或卡密错误' };
    }

    return { ok: true };
}

function resetPasswordByCard(username, cardCode, newPassword) {
    username = normalizeUsername(username);
    loadUsers();
    const ownership = verifyCardOwnership(username, cardCode);
    if (!ownership.ok) return ownership;

    const pwdResult = validatePasswordStrength(newPassword);
    if (!pwdResult.valid) return { ok: false, error: pwdResult.errors.join('；') };

    const user = users.find(u => u.username === username);
    user.password = hashPassword(newPassword);
    if (user.mustChangePassword) delete user.mustChangePassword;
    clearFailedAttempts(username);
    saveUsers();

    return { ok: true, message: '密码重置成功' };
}

// ==================== 登录日志系统 ====================

let loginLogs = [];
let logIdCounter = 0;

function loadLoginLogs() {
    ensureDataDir();
    try {
        if (fs.existsSync(LOGIN_LOGS_FILE)) {
            const data = JSON.parse(fs.readFileSync(LOGIN_LOGS_FILE, 'utf8'));
            loginLogs = Array.isArray(data?.logs) ? data.logs : [];
            logIdCounter = Number(data?.counter) || 0;
        } else {
            loginLogs = [];
            logIdCounter = 0;
        }
    } catch {
        loginLogs = [];
        logIdCounter = 0;
    }
}

function saveLoginLogs() {
    try {
        writeJsonFile(LOGIN_LOGS_FILE, { logs: loginLogs, counter: logIdCounter });
    } catch (err) {
        console.error('保存登录日志失败:', err.message);
    }
}

function addLoginLog(event, username, errorType, ip, userAgent) {
    loadLoginLogs();
    logIdCounter++;
    loginLogs.push({
        id: String(logIdCounter),
        timestamp: Date.now(),
        event,
        username: normalizeUsername(username) || 'unknown',
        errorType: errorType || null,
        ip: String(ip || 'unknown').slice(0, 128),
        userAgent: String(userAgent || 'unknown').slice(0, 512)
    });

    // 只保留最近 5000 条日志
    if (loginLogs.length > 5000) {
        loginLogs = loginLogs.slice(-5000);
    }

    saveLoginLogs();
}

function getLoginLogs(limit = 100, offset = 0) {
    loadLoginLogs();
    const numLimit = Math.min(Math.max(Number.parseInt(limit, 10) || 100, 1), 500);
    const numOffset = Math.max(Number.parseInt(offset, 10) || 0, 0);
    const reversed = loginLogs.slice().reverse();
    return {
        logs: reversed.slice(numOffset, numOffset + numLimit),
        total: reversed.length
    };
}

function clearLoginLogs() {
    loadLoginLogs();
    loginLogs = [];
    logIdCounter = 0;
    saveLoginLogs();
    return { ok: true };
}

// 初始化
loadLoginLogs();

// ==================== 模块导出 ====================

module.exports = {
    validateUser,
    registerUser,
    renewUser,
    getAllUsers,
    getAllUsersWithPassword,
    getUserAuthState,
    getUserRole,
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
    getUserOfflineReminder,
    setUserOfflineReminder,
    getUserAccountLimit,
    canAddAccount,
    isUserBannedState,
    isUserExpiredState,
    isCardExpired,
    DEFAULT_ACCOUNT_LIMIT,
    getCardClaimStatus,
    getAvailableTimeCardCount,
    setCardClaimStatus,
    claimCardByUA,
    getCardClaimRecords,
    clearExpiredClaimRecords,
    isSuperAdmin,
    clearExpiredUsers,
    getUserCount,
    checkRateLimit,
    checkPublicRateLimit,
    clearIpAttempts,
    verifyCardOwnership,
    resetPasswordByCard,
    addLoginLog,
    getLoginLogs,
    clearLoginLogs,
    normalizeCardCode,
    generateCardCode,
    validatePasswordStrength
};
