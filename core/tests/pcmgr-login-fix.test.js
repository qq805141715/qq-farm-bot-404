const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcmgr-login-fix-'));
process.env.FARM_DATA_DIR = dataDir;
test.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

const http = require('../dist/services/wx-login/channels/http');
const transport = require('../dist/services/wx-login/channels/pcmgr-transport');
const registry = require('../dist/services/wx-login/channels/registry');
const { pcmgrChannel } = require('../dist/services/wx-login/channels/pcmgr');
const { pbBytes, pbVarint } = require('../dist/services/wx-login/channels/pb');
const { CookieJar } = require('../dist/services/wx-login/channels/http');

const HOST = 'wx5cd60c5d4817a188';
const ACCOUNT = '9007199254740993'; // 2^53 + 1，JS Number 无法精确表示
const AUTH_CODE = 'AUTH-CODE-Fixture_123';

function makeLoginBuffer() {
    return Buffer.concat([
        pbBytes(1, Buffer.from('ticket-fixture')),
        pbBytes(2, Buffer.alloc(6, 0x11)),
        pbBytes(3, HOST),
    ]).toString('base64');
}

function okBufferReply(loginBuffer) {
    return Buffer.concat([pbVarint(1, 0), pbBytes(3, loginBuffer)]);
}

function rejectedReply(code = 2) {
    return pbVarint(1, code);
}

function exchangeHttpResponse() {
    // 直接拼原始 JSON，确保 accountId 以 64 位整数原样到达，不在测试夹具里先被 JS Number 舍入。
    const body = `{"ret":0,"data":{"resp":{"retCode":0,"wxscope":["snsapi_login","snsapi_runtime_pcsdk"],`
        + `"accountId":${ACCOUNT},"loginkey":"loginkey-fixture","renewalTime":3600,`
        + '"thirdPartyAccInfo":{"unionId":"union-fixture","nickName":"管家测试","headUrl":"https://example.invalid/avatar.png"}}}}';
    return { status: 200, headers: new Headers(), body: Buffer.from(body), url: 'https://jprx.m.qq.com/data/3078/forward' };
}

test('渠道表：应用宝类只保留应用宝2，电脑管家启用并默认', () => {
    const channels = registry.listChannels();
    assert.deepEqual(channels.map(item => item.id), ['pcmgr', 'appstore2', 'gameassist', 'ldplayer', 'qbbrowser']);
    assert.deepEqual(channels.filter(item => item.id.startsWith('appstore')).map(item => item.id), ['appstore2']);
    assert.equal(registry.defaultChannel(), 'pcmgr');
    assert.equal(registry.getChannel().id, 'pcmgr');
    assert.equal(registry.getChannel().label, '腾讯电脑管家');
    assert.equal(registry.isChannelAvailable('pcmgr'), true);
    assert.equal(registry.isChannelAvailable('appstore2'), true);
    assert.equal(registry.isChannelAvailable('appstore'), false, '旧应用宝禁止新建扫码');
    assert.equal(registry.isChannelAvailable('qbbrowser'), false);
    assert.equal(registry.getChannel('appstore').label, '应用宝', '历史 provider=appstore 凭据仍可解析');
});

test('电脑管家传输：readTopLevel 保留 int64 原始 BigInt，默认头长度 22 / legacy 20', () => {
    const raw = pbVarint(3, BigInt(ACCOUNT));
    const fields = transport.readTopLevel(raw, 'test');
    assert.equal(fields.get(3).big, BigInt(ACCOUNT));
    assert.equal(fields.get(3).int, Number(BigInt(ACCOUNT)));
    assert.notEqual(BigInt(fields.get(3).int), BigInt(ACCOUNT), '夹具确认该值超出 Number 安全精度');

    const source = fs.readFileSync(path.join(__dirname, '../src/services/wx-login/channels/pcmgr-transport.ts'), 'utf8');
    assert.match(source, /options: \{ legacyHead\?: boolean \} = \{\}/);
    assert.match(source, /Buffer\.from\(\[0x1a, 0x16\]\)/, '默认请求头必须声明 22 字节昵称字段');
    assert.match(source, /Buffer\.from\(\[0x1a, 0x14\]\)/, '保留旧版 20 字节头用于回退尝试');
    assert.match(source, /out\.set\(field, \{ int: Number\(value\), big: value \}\)/);
});

test('电脑管家兑换：64 位 accountId 不丢精度，依次回退 legacyHead 与 authCode', async t => {
    const originalTransport = transport.callPcmgr;
    const originalHttp = http.httpRequest;
    t.after(() => {
        transport.callPcmgr = originalTransport;
        http.httpRequest = originalHttp;
    });

    const loginBuffer = makeLoginBuffer();
    const calls = [];
    transport.callPcmgr = async (command, guid, request, timeoutMs, options = {}) => {
        calls.push({ command, guid: Buffer.from(guid), request: Buffer.from(request), options: { ...options } });
        if (calls.length <= 2) return rejectedReply(2);
        return okBufferReply(loginBuffer);
    };

    let exchangeBody = null;
    http.httpRequest = async (url, jar, options) => {
        exchangeBody = JSON.parse(options.body);
        return exchangeHttpResponse();
    };

    const credential = await pcmgrChannel.exchange(AUTH_CODE, { jar: new CookieJar(), state: '123' });
    assert.equal(exchangeBody.req.authCode, AUTH_CODE);
    assert.equal(exchangeBody.req.platType, 3);
    assert.equal(exchangeBody.req.loginAccType, 32);
    assert.equal(credential.openid, `pcmgr:${ACCOUNT}`, 'accountId 必须保留 64 位精度');
    assert.equal(credential.unionid, 'union-fixture');
    assert.equal(credential.nickname, '管家测试');
    assert.equal(credential.loginBuffer, loginBuffer);
    assert.equal(credential.providerData.accountId, ACCOUNT);
    assert.equal(typeof credential.providerData.accountId, 'string');
    assert.equal(credential.accessToken, 'loginkey-fixture');
    assert.equal(credential.refreshToken, 'loginkey-fixture');
    assert.equal(credential.expiresIn, 3600);

    assert.equal(calls.length, 3, 'base 失败 → legacyHead 失败 → 带 authCode 成功');
    assert.deepEqual(calls.map(item => item.command), [20138, 20138, 20138]);
    assert.equal(calls[0].options.legacyHead, undefined);
    assert.equal(calls[1].options.legacyHead, true);
    assert.equal(calls[2].options.legacyHead, undefined);
    const firstFields = transport.readTopLevel(calls[0].request, 'test');
    assert.equal(firstFields.get(1).big, BigInt(ACCOUNT));
    const authFields = transport.readTopLevel(calls[2].request, 'test');
    assert.equal(authFields.get(1).big, BigInt(ACCOUNT));
    assert.equal(authFields.get(4).bytes.toString(), AUTH_CODE);
});

test('电脑管家兑换：前六种取票形态都失败时回退空 tmpToken 字段', async t => {
    const originalTransport = transport.callPcmgr;
    const originalHttp = http.httpRequest;
    t.after(() => {
        transport.callPcmgr = originalTransport;
        http.httpRequest = originalHttp;
    });

    const loginBuffer = makeLoginBuffer();
    const calls = [];
    transport.callPcmgr = async (command, guid, request, timeoutMs, options = {}) => {
        calls.push({ command, request: Buffer.from(request), options: { ...options } });
        if (calls.length <= 5) return rejectedReply(2);
        return okBufferReply(loginBuffer);
    };
    http.httpRequest = async () => exchangeHttpResponse();

    const credential = await pcmgrChannel.exchange(AUTH_CODE, { jar: new CookieJar(), state: '123' });
    assert.equal(credential.loginBuffer, loginBuffer);
    assert.equal(calls.length, 6);
    const emptyAuthCodeFields = transport.readTopLevel(calls[4].request, 'test');
    assert.equal(emptyAuthCodeFields.get(4).bytes.length, 0);
    const emptyTmpTokenFields = transport.readTopLevel(calls[5].request, 'test');
    assert.equal(emptyTmpTokenFields.get(5).bytes.length, 0);
});

test('电脑管家续期：20042 校验 64 位 accountId、更新 loginkey 并重新取票', async t => {
    const originalTransport = transport.callPcmgr;
    t.after(() => { transport.callPcmgr = originalTransport; });

    const loginBuffer = makeLoginBuffer();
    const newKey = 'loginkey-rotated';
    const commands = [];
    transport.callPcmgr = async (command, guid, request, timeoutMs) => {
        commands.push(command);
        const fields = transport.readTopLevel(request, 'test');
        if (command === 20042) {
            assert.equal(fields.get(2).big ?? BigInt(fields.get(2).int), BigInt(ACCOUNT));
            return Buffer.concat([
                pbVarint(1, 0),
                pbVarint(2, 2),
                pbVarint(3, BigInt(ACCOUNT)),
                pbBytes(4, newKey),
                pbVarint(5, 7200),
            ]);
        }
        if (command === 20138) {
            assert.equal(fields.get(1).big, BigInt(ACCOUNT));
            assert.equal(fields.get(2).bytes.toString(), newKey);
            return okBufferReply(loginBuffer);
        }
        throw new Error(`unexpected command ${command}`);
    };

    const credential = {
        provider: 'pcmgr',
        openid: `pcmgr:${ACCOUNT}`,
        unionid: 'union-fixture',
        nickname: '管家测试',
        loginBuffer,
        accessToken: 'old-key',
        refreshToken: 'old-key',
        loginType: 'WX',
        expiresAt: Date.now(),
        expiresIn: 1,
        observedAt: Date.now(),
        hostAppId: HOST,
        providerData: {
            accountId: ACCOUNT,
            loginKey: 'old-key',
            clientGuid: 'a'.repeat(32),
            unionId: 'union-fixture',
            nickname: '管家测试',
            avatar: '',
            renewedAt: 1,
            renewInterval: 1,
        },
    };
    let rotatedSeen = null;
    const rotated = await pcmgrChannel.refresh(credential, {
        jar: new CookieJar(),
        state: '',
        onRotated: value => { rotatedSeen = value; },
    });
    assert.deepEqual(commands, [20042, 20138]);
    assert.equal(rotated.accessToken, newKey);
    assert.equal(rotated.refreshToken, newKey);
    assert.equal(rotated.expiresIn, 7200);
    assert.equal(rotated.loginBuffer, loginBuffer);
    assert.equal(rotated.providerData.loginKey, newKey);
    assert.equal(rotated.providerData.renewInterval, 7200);
    assert.equal(rotatedSeen.refreshToken, newKey);
});
