const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-login-env-defaults-'));
process.env.FARM_DATA_DIR = dataDir;
process.env.QQ_QR_LOGIN_ENABLED = 'true';
process.env.QQ_QR_LOGIN_ENDPOINT = 'http://qq-miniapp-auth:8787';
process.env.QQ_QR_LOGIN_SIGNATURE = 'compose-signing-secret-fixture';
test.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

const store = require('../dist/models/store/global-config');

test('Docker Compose 环境变量自动开启 QQ 扫码并注入授权服务地址和签名', () => {
    const settings = store.getLoginSettings();
    assert.equal(settings.qqQrLogin, true);
    assert.equal(settings.napCatEndpoint, 'http://qq-miniapp-auth:8787');
    assert.equal(settings.napCatSignature, 'compose-signing-secret-fixture');
    assert.equal(settings.wechatQrLogin !== false, true, '微信扫码默认设置不应被破坏');
});
