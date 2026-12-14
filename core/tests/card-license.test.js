const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-farm-card-license-test-'));
process.env.FARM_DATA_DIR = dataDir;
delete process.env.FARM_ADMIN_USERNAME;
delete process.env.FARM_ADMIN_PASSWORD;
delete process.env.ADMIN_PASSWORD;

const userStore = require('../dist/models/user-store');
const { createAdminSessionManager } = require('../dist/controllers/admin-session-manager');

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

test('默认管理员初始化，且密码校验不区分输入空白', () => {
    const admin = userStore.validateUser('admin', 'admin', '127.0.0.1');
    assert.equal(admin.username, 'admin');
    assert.equal(admin.role, 'admin');
    assert.equal(admin.error, undefined);
    const failed = userStore.validateUser('admin', 'wrong-password', '127.0.0.2');
    assert.equal(failed.error, 'invalid_credentials');
});

test('卡密使用加密随机大写编码并支持时间卡注册与时长续费', () => {
    const hourCard = userStore.createCard('小时卡', 2, 'time', { durationValue: 2, durationUnit: 'hour' });
    assert.match(hourCard.code, /^[A-Z2-9]{16}$/);
    assert.equal(hourCard.durationUnit, 'hour');
    assert.equal(hourCard.isPermanent, false);

    const reg = userStore.registerUser('alice_1', 'StrongPass1', hourCard.code.toLowerCase());
    assert.equal(reg.ok, true);
    assert.equal(reg.user.accountLimit, 1);
    assert.equal(reg.user.card.durationValue, 2);
    assert.equal(reg.user.card.durationUnit, 'hour');

    // 卡密大小写不敏感，且同一卡密不可重复注册
    const duplicate = userStore.registerUser('alice_2', 'StrongPass1', hourCard.code);
    assert.equal(duplicate.ok, false);

    const beforeExpiry = reg.user.card.expiresAt;
    const renewCard = userStore.createCard('续费卡', 1, 'time', { durationValue: 1, durationUnit: 'day' });
    const renewed = userStore.renewUser('alice_1', renewCard.code);
    assert.equal(renewed.ok, true);
    assert.equal(renewed.card.expiresAt, beforeExpiry + DAY_MS);
    assert.equal(renewed.card.durationMs, 2 * HOUR_MS + DAY_MS);
});

test('额度卡增加账号额度，永久卡设置永久有效，封禁用户不可续费', () => {
    const quotaCard = userStore.createCard('额度卡', 3, 'quota', { value: 3 });
    assert.equal(quotaCard.type, 'quota');
    assert.equal(quotaCard.value, 3);
    const renewed = userStore.renewUser('alice_1', quotaCard.code);
    assert.equal(renewed.ok, true);
    assert.equal(renewed.accountLimit, 4);
    assert.equal(renewed.cardType, 'quota');

    const permanentCard = userStore.createCard('永久卡', -1, 'time', { isPermanent: true });
    const permanent = userStore.renewUser('alice_1', permanentCard.code);
    assert.equal(permanent.ok, true);
    assert.equal(permanent.card.isPermanent, true);
    assert.equal(permanent.card.expiresAt, null);
    assert.equal(permanent.card.days, -1);

    const extraTime = userStore.createCard('多余时间卡', 1, 'time', { durationUnit: 'day' });
    const rejected = userStore.renewUser('alice_1', extraTime.code);
    assert.equal(rejected.ok, false);
    // 未消耗的卡密仍可被其他用户使用
    const unused = userStore.getAllCards().find(card => card.code === extraTime.code);
    assert.equal(unused.usedBy, null);

    userStore.updateUser('alice_1', { enabled: false });
    const newUserCard = userStore.createCard('新用户卡', 1, 'time', { durationValue: 1, durationUnit: 'day' });
    userStore.registerUser('bob_1', 'StrongPass1', newUserCard.code);
    const bannedRenew = userStore.createCard('被封续费', 1, 'time', { durationValue: 1, durationUnit: 'day' });
    const bannedResult = userStore.renewUser('alice_1', bannedRenew.code);
    assert.equal(bannedResult.ok, false);
    assert.equal(userStore.getAllCards().find(card => card.code === bannedRenew.code).usedBy, null);
    userStore.updateUser('alice_1', { enabled: true });
});

test('管理员编辑用户校验额度/到期时间，重命名同步卡密归属与账号归属', () => {
    const badLimit = userStore.editUser('bob_1', { accountLimit: 0 });
    assert.equal(badLimit.ok, false);
    const badExpiry = userStore.editUser('bob_1', { expiresAt: 'not-a-timestamp' });
    assert.equal(badExpiry.ok, false);

    const target = Date.now() + 5 * DAY_MS;
    const edited = userStore.editUser('bob_1', {
        newUsername: 'bob_renamed',
        accountLimit: 5,
        expiresAt: target,
    });
    assert.equal(edited.ok, true);
    assert.equal(edited.user.username, 'bob_renamed');
    assert.equal(edited.user.accountLimit, 5);
    assert.equal(edited.user.card.expiresAt, target);

    // bob_1 注册时的卡密 usedBy 应同步改名，改密找回仍有效
    const owned = userStore.getAllCards().find(card => card.usedBy === 'bob_renamed');
    assert.ok(owned);
    assert.equal(userStore.verifyCardOwnership('bob_renamed', owned.code).ok, true);
    assert.equal(userStore.verifyCardOwnership('bob_1', owned.code).ok, false);

    const reset = userStore.resetPasswordByCard('bob_renamed', owned.code, 'NewStrongPass2');
    assert.equal(reset.ok, true);
    assert.equal(userStore.validateUser('bob_renamed', 'NewStrongPass2', '127.0.0.3').username, 'bob_renamed');
});

test('卡密领取按 IP + UA 指纹限频，避免同浏览器版本全局只能领一次', () => {
    userStore.setCardClaimStatus(true);
    const ua = 'Mozilla/5.0 Chrome/120.0.0.0 Safari/537.36';
    const first = userStore.claimCardByUA(ua, null, '10.0.0.1');
    assert.equal(first.ok, true);
    const sameFingerprint = userStore.claimCardByUA(ua, null, '10.0.0.1');
    assert.equal(sameFingerprint.ok, false);
    const anotherIp = userStore.claimCardByUA(ua, null, '10.0.0.2');
    assert.equal(anotherIp.ok, true);
    assert.ok(userStore.getCardClaimRecords().length >= 2);
    userStore.setCardClaimStatus(false);
});

test('会话管理器刷新用户状态：封禁立即拒绝，过期仅允许续费相关路径', () => {
    const timeCard = userStore.createCard('会话卡', 1, 'time', { durationValue: 1, durationUnit: 'day' });
    userStore.registerUser('carol_1', 'StrongPass1', timeCard.code);
    const logger = { warn() {}, info() {}, error() {} };
    const manager = createAdminSessionManager({
        logger,
        getIo: () => null,
        resolveFreshUser: username => userStore.getUserAuthState(username),
        isUserBanned: user => userStore.isUserBannedState(user),
        isUserExpired: user => userStore.isUserExpiredState(user),
    });

    const fresh = userStore.getUserAuthState('carol_1');
    const token = manager.createAdminSession(fresh);

    function runMiddleware(reqPath) {
        let status = 200;
        let body = null;
        let nextCalled = false;
        const req = { headers: { 'x-admin-token': token }, path: reqPath };
        const res = {
            status(code) { status = code; return this; },
            json(value) { body = value; return this; },
        };
        manager.requireAdminToken(req, res, () => { nextCalled = true; });
        return { req, status, body, nextCalled };
    }

    assert.equal(runMiddleware('/accounts').nextCalled, true);

    // 让卡密过期：允许访问 /user/me 与 /user/renew，其余账号接口被拒绝
    userStore.editUser('carol_1', { expiresAt: Date.now() - 1000 });
    const expiredMe = runMiddleware('/user/me');
    assert.equal(expiredMe.nextCalled, true);
    const expiredAccounts = runMiddleware('/accounts');
    assert.equal(expiredAccounts.status, 403);
    assert.equal(expiredAccounts.body.errorType, 'expired');

    // 续费恢复后重新可访问
    const newCard = userStore.createCard('恢复卡', 1, 'time', { durationValue: 1, durationUnit: 'day' });
    assert.equal(userStore.renewUser('carol_1', newCard.code).ok, true);
    assert.equal(runMiddleware('/accounts').nextCalled, true);

    // 封禁立即拒绝并吊销会话
    userStore.updateUser('carol_1', { enabled: false });
    const banned = runMiddleware('/accounts');
    assert.equal(banned.status, 403);
    assert.equal(banned.body.errorType, 'banned');
    assert.equal(manager.hasToken(token), false);
});
