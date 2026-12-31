const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '../..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');

test('Docker Compose 默认打包机器人与 NapCat、qq-miniapp-auth 一体部署', () => {
    const compose = read('docker-compose.yml');
    const serviceBlock = compose.split('\nvolumes:')[0];
    const services = [...serviceBlock.matchAll(/^  ([a-z0-9-]+):\s*$/gm)].map(match => match[1]);
    assert.deepEqual(services, ['qq-farm-bot', 'napcat', 'qq-miniapp-auth']);

    assert.match(compose, /QQ_QR_LOGIN_ENABLED: \$\{QQ_QR_LOGIN_ENABLED:-true\}/);
    assert.match(compose, /QQ_QR_LOGIN_ENDPOINT: \$\{QQ_QR_LOGIN_ENDPOINT:-http:\/\/qq-miniapp-auth:8787\}/);
    assert.match(compose, /QQ_QR_LOGIN_SIGNATURE: \$\{QQ_QR_LOGIN_SIGNATURE:-qq-farm-qq-login-signing-secret-local\}/);
    assert.match(compose, /NAPCAT_SHARED_TOKEN: \$\{NAPCAT_SHARED_TOKEN:-qq-farm-qq-login-napcat-token-local\}/);
    assert.match(compose, /NAPCAT_API_URL: http:\/\/napcat:3000/);
    assert.match(compose, /NAPCAT_WEBUI_API_URL: http:\/\/napcat:6099\/api/);
    assert.match(compose, /NAPCAT_OPEN_AUTH_PLUGIN_URL: http:\/\/napcat:6099\/plugin\/qq-miniapp-openauth\/api/);
    assert.match(compose, /API_SIGNING_SECRET: \$\{QQ_QR_LOGIN_SIGNATURE:-qq-farm-qq-login-signing-secret-local\}/);
    assert.match(compose, /condition: service_healthy/);
    assert.match(compose, /shm_size: "1gb"/);
    assert.match(compose, /qq-farm-napcat-config:\/app\/napcat\/config/);
    assert.match(compose, /qq-farm-napcat-qq:\/app\/\.config\/QQ/);
    assert.match(compose, /qq-farm-napcat-auth:\/app\/napcat-auth/);
    assert.equal(compose.includes('mlikiowa/napcat-docker:latest'), false);
    assert.match(compose, /ghcr\.io\/xueyuanpang-google\/napcat:v4\.18\.42/);
});

test('NapCat 启动脚本自动生成共享 token、WebUI 和 OneBot HTTP 配置', () => {
    const entry = read('napcat/docker-entrypoint.sh');
    assert.match(entry, /NAPCAT_SHARED_TOKEN/);
    assert.match(entry, /webui_config=.*webui\.json/);
    assert.match(entry, /loginRate = 100/);
    assert.match(entry, /onebot_config=.*onebot11\.json/);
    assert.match(entry, /httpServers:/);
    assert.match(entry, /port: 3000/);
    assert.match(entry, /qq-miniapp-openauth/);
    assert.ok(
        entry.indexOf('cp -rf /app/NapCat.Shell') < entry.indexOf('webui_config='),
        '首次启动必须先解压 / 覆盖 NapCat 模板，再写 WebUI 配置，避免被模板覆盖',
    );
    assert.match(read('napcat/Dockerfile'), /ghcr\.io\/xueyuanpang-google\/napcat:v4\.18\.42/);
});

test('qq-miniapp-auth 已内嵌源码并保留 token 失效自动重试', () => {
    for (const rel of ['qq-miniapp-auth/Dockerfile', 'qq-miniapp-auth/package.json', 'qq-miniapp-auth/package-lock.json', 'qq-miniapp-auth/bridge.js', 'qq-miniapp-auth/server.js', 'qq-miniapp-auth/start-all.js']) {
        assert.equal(fs.existsSync(path.join(root, rel)), true, `${rel} 应随仓库提交`);
    }
    const server = read('qq-miniapp-auth/server.js');
    assert.match(server, /unauthorized\|credential\|token\|凭证\|认证/);
    const dockerfile = read('qq-miniapp-auth/Dockerfile');
    assert.match(dockerfile, /npm ci --omit=dev/);
    assert.match(dockerfile, /COPY bridge\.js server\.js start-all\.js/);
    assert.match(read('.env.compose.example'), /QQ_QR_LOGIN_ENABLED=true/);
    assert.match(read('.env.compose.example'), /NAPCAT_SHARED_TOKEN=/);
    assert.match(read('core/src/models/store/global-config.ts'), /applyLoginEnvDefaults\(\)/);
});

test('扫码确认后等待 NapCat OneBot 就绪，并保留授权失败的真实原因', () => {
    const bridge = read('qq-miniapp-auth/bridge.js');
    assert.match(bridge, /napcatReadyTimeoutMs/);
    assert.match(bridge, /async function waitForNapcatProfile/);
    assert.match(bridge, /async function invokeOpenAuthWhenReady/);
    assert.ok(
        bridge.indexOf('await waitForNapcatProfile()') < bridge.indexOf('await invokeOpenAuthWhenReady('),
        '必须先等待登录资料可读，再请求小程序授权 Code',
    );
    assert.match(bridge, /OneBot context not available/);

    const service = read('core/src/services/qq-login/service.ts');
    assert.match(service, /case 'MINIAPP_FAILED'/);
    assert.match(service, /NapCat 小程序授权失败/);
    assert.match(service, /case 'LOGOUT_FAILED'/);
    assert.match(service, /const detail = String\(data\?\.error/);
});
