export {};

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { httpRequest, numericCode } from './http';
import { callPcmgr, encodeVarint, readTopLevel } from './pcmgr-transport';
import type { ChannelCredential, ExchangeContext, OAuthSpec, RefreshContext, ScanChannel } from './types';
import { ChannelExchangeError } from './types';

const { getDataFile } = require('../../../config/runtime-paths');

/**
 * 腾讯电脑管家渠道：扫码拿 authCode → jprx 换 accountId/loginkey →
 * 走管家原生传输取 loginBuffer（20138），并用 20042 轮换 loginkey。
 *
 * 真实凭据链路修复（移植自 qq-farm-evolution）：
 * - accountId 是 int64，JSON 数字超过 2^53 会丢精度，解析前先转成字符串，全程用 BigInt；
 * - 20138 请求头的昵称字段是 22 字节（旧实现错写成 20 字节，导致业务包被拒）；
 * - 取票失败时依次回退旧版头、携带 authCode 字段、空 authCode、tmpToken，再尝试 20042 轮换后重取。
 */

const OAUTH_APP_ID = 'wx5cd60c5d4817a188';
const HOST_APP_ID = 'wx5cd60c5d4817a188';
const OAUTH_REDIRECT = 'https://security.guanjia.qq.com/login';
const EXCHANGE_URL = 'https://jprx.m.qq.com/data/3078/forward';
const COMMAND_FETCH_BUFFER = 20138;
const COMMAND_RENEW_KEY = 20042;

export interface PcmgrCredential {
    /** 管家账号 ID 可能是 64 位整数，不能经过 JS Number。 */
    accountId: string;
    loginKey: string;
    clientGuid: string;
    unionId: string;
    nickname: string;
    avatar: string;
    renewedAt: number;
    renewInterval: number;
}

function hexGuid(value?: string): string {
    const normalized = String(value || '').trim().toLowerCase();
    if (/^[0-9a-f]{32}$/.test(normalized)) return normalized;
    return crypto.randomBytes(16).toString('hex');
}

function validAccountId(value: unknown): string {
    const accountId = String(value ?? '').trim();
    if (!/^[1-9]\d{0,18}$/.test(accountId) || BigInt(accountId) > 9223372036854775807n) return '';
    return accountId;
}

async function exchangeCode(code: string, guid: string, timeoutMs: number): Promise<PcmgrCredential> {
    // 结构移植自管家官方客户端：platType 3 / loginAccType 32 是微信小程序扫码。
    const body = JSON.stringify({
        req: { platType: 3, loginAccType: 32, authCode: code, clientGuid: guid },
    });
    const response = await httpRequest(EXCHANGE_URL, null, {
        method: 'POST',
        body,
        timeout: timeoutMs,
        headers: { 'Content-Type': 'application/json' },
    });
    if (response.status !== 200) {
        throw new ChannelExchangeError('pcmgr', 'oauth_callback', `HTTP ${response.status}`);
    }
    let data: any;
    try {
        const rawText = response.body.toString('utf8');
        if (rawText.length > 1_000_000) throw new Error('oversized');
        // 先给 accountId 加引号再 JSON.parse，避免 Number 精度丢失。
        const safeText = rawText.replace(/("accountId"\s*:\s*)(\d+)/g, '$1"$2"');
        data = JSON.parse(safeText);
    } catch {
        throw new ChannelExchangeError('pcmgr', 'oauth_callback', 'invalid JSON response');
    }
    const gateway = numericCode(data?.ret);
    const resp = data?.data?.resp || {};
    const business = numericCode(resp?.retCode);
    if (gateway !== 0 || business !== 0) {
        throw new ChannelExchangeError('pcmgr', 'oauth_callback', 'code exchange rejected', business ?? gateway);
    }
    const scopeRaw = resp?.wxscope;
    const scopes = Array.isArray(scopeRaw)
        ? scopeRaw.map((item: any) => String(item))
        : String(scopeRaw || '').split(',');
    if (!scopes.some((scope: string) => scope.trim() === 'snsapi_runtime_pcsdk')) {
        throw new ChannelExchangeError('pcmgr', 'oauth_callback', 'missing snsapi_runtime_pcsdk scope');
    }
    const accountId = validAccountId(resp?.accountId);
    const loginKey = String(resp?.loginkey || '');
    if (!accountId || !loginKey || Buffer.byteLength(loginKey) > 1024) {
        throw new ChannelExchangeError('pcmgr', 'oauth_callback', 'invalid account identity');
    }
    const interval = numericCode(resp?.renewalTime) ?? 0;
    return {
        accountId,
        loginKey,
        clientGuid: guid,
        unionId: String(resp?.thirdPartyAccInfo?.unionId || ''),
        nickname: String(resp?.thirdPartyAccInfo?.nickName || ''),
        avatar: String(resp?.thirdPartyAccInfo?.headUrl || ''),
        renewedAt: Math.floor(Date.now() / 1000),
        renewInterval: interval >= 0 && interval <= 365 * 86400 ? interval : 0,
    };
}

function appendStringField(parts: Buffer[], field: number, value: string): void {
    const body = Buffer.from(String(value || ''), 'utf8');
    parts.push(Buffer.from([field * 8 + 2]), encodeVarint(body.length), body);
}

function buildFetchBufferRequest(
    credential: PcmgrCredential,
    extra: { includeAuthCode?: boolean; authCode?: string; includeTmpToken?: boolean; tmpToken?: string } = {},
): Buffer {
    const parts: Buffer[] = [
        Buffer.from([0x08]), encodeVarint(BigInt(credential.accountId)),
        Buffer.from([0x12]), encodeVarint(Buffer.byteLength(credential.loginKey)), Buffer.from(credential.loginKey),
        Buffer.from([0x1a]), encodeVarint(32), Buffer.from(credential.clientGuid),
    ];
    if (extra.includeAuthCode) appendStringField(parts, 4, extra.authCode || '');
    if (extra.includeTmpToken) appendStringField(parts, 5, extra.tmpToken || '');
    return Buffer.concat(parts);
}

function parseRenewResponse(raw: Buffer, credential: PcmgrCredential): { newKey?: string; interval?: number; code?: number } {
    const fields = readTopLevel(raw, 'refresh_token');
    const result = fields.get(1)?.int ?? 0;
    if (result !== 0) return { code: Number(BigInt.asIntN(32, BigInt(result))) };
    const responseAccountId = fields.get(3)?.big ?? (fields.get(3)?.int !== undefined ? BigInt(fields.get(3)!.int!) : 0n);
    if ((fields.get(2)?.int ?? 0) !== 2 || responseAccountId !== BigInt(credential.accountId)) return { code: -1 };
    const newKey = fields.get(4)?.bytes?.toString() || '';
    const interval = fields.get(5)?.int || 0;
    if (!newKey || interval < 1 || interval > 0x7fffffff) return { code: -1 };
    return { newKey, interval };
}

function logPcmgrAttempts(attempts: Array<Record<string, any>>): void {
    if (attempts.length <= 1) return;
    try {
        console.warn('[wx-login-diag] pcmgr login_buffer recovered', attempts.map(item => ({
            name: item.name,
            ok: item.ok === true,
            code: item.code ?? null,
        })));
    } catch {}
}

function writePcmgrDebug(payload: any): void {
    try {
        const file = getDataFile('pcmgr-debug-auth.json');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    } catch {}
}

function buildRenewRequest(credential: PcmgrCredential): Buffer {
    return Buffer.concat([
        Buffer.from([0x08, 0x02]),
        Buffer.from([0x10]), encodeVarint(BigInt(credential.accountId)),
        Buffer.from([0x1a]), encodeVarint(Buffer.byteLength(credential.loginKey)), Buffer.from(credential.loginKey),
        Buffer.from([0x22]), encodeVarint(32), Buffer.from(credential.clientGuid),
    ]);
}

function parseBufferResponse(raw: Buffer): string {
    const fields = readTopLevel(raw, 'login_buffer');
    const code = fields.get(1)?.int || 0;
    if (code !== 0) {
        throw new ChannelExchangeError('pcmgr', 'login_buffer', 'credential response rejected', Number(BigInt.asIntN(32, BigInt(code))));
    }
    const buffer = fields.get(3)?.bytes?.toString() || '';
    if (!buffer) throw new ChannelExchangeError('pcmgr', 'login_buffer', 'response has no login buffer');
    return buffer;
}

function assertBuffer(loginBuffer: string): void {
    const raw = Buffer.from(String(loginBuffer || ''), 'base64');
    if (!raw.length || raw.toString('base64') !== loginBuffer) {
        throw new ChannelExchangeError('pcmgr', 'login_buffer', 'ticket provider mismatch');
    }
    let ticket: Map<number, any>;
    try {
        ticket = readTopLevel(raw, 'login_buffer');
    } catch {
        throw new ChannelExchangeError('pcmgr', 'login_buffer', 'ticket provider mismatch');
    }
    if (!(ticket.get(1)?.bytes?.length) || !(ticket.get(2)?.bytes?.length)
        || ticket.get(3)?.bytes?.toString() !== HOST_APP_ID) {
        throw new ChannelExchangeError('pcmgr', 'login_buffer', 'ticket provider mismatch');
    }
}

async function fetchBuffer(
    credential: PcmgrCredential,
    timeoutMs: number,
    options: { authCode?: string } = {},
): Promise<string> {
    const guid = Buffer.from(credential.clientGuid, 'hex');
    const attempts: Array<Record<string, any>> = [];
    const run = async (
        name: string,
        extra: { includeAuthCode?: boolean; authCode?: string; includeTmpToken?: boolean; tmpToken?: string } = {},
        transportOptions: { legacyHead?: boolean } = {},
    ): Promise<string | null> => {
        try {
            const raw = await callPcmgr(
                COMMAND_FETCH_BUFFER,
                guid,
                buildFetchBufferRequest(credential, extra),
                timeoutMs,
                transportOptions,
            );
            const buffer = parseBufferResponse(raw);
            assertBuffer(buffer);
            attempts.push({ name, ok: true });
            return buffer;
        } catch (error: any) {
            attempts.push({
                name,
                ok: false,
                stage: error?.stage || null,
                code: error?.code ?? null,
                message: String(error?.message || error).slice(0, 120),
            });
            return null;
        }
    };

    let buffer = await run('base');
    if (buffer) return buffer;
    buffer = await run('legacy-head', {}, { legacyHead: true });
    if (buffer) { logPcmgrAttempts(attempts); return buffer; }
    buffer = await run('authcode', { includeAuthCode: true, authCode: options.authCode || '' });
    if (buffer) { logPcmgrAttempts(attempts); return buffer; }
    buffer = await run('authcode-legacy-head', { includeAuthCode: true, authCode: options.authCode || '' }, { legacyHead: true });
    if (buffer) { logPcmgrAttempts(attempts); return buffer; }
    buffer = await run('empty-authcode', { includeAuthCode: true, authCode: '' });
    if (buffer) { logPcmgrAttempts(attempts); return buffer; }
    buffer = await run('empty-tmp-token', { includeTmpToken: true, tmpToken: '' });
    if (buffer) { logPcmgrAttempts(attempts); return buffer; }

    // 最后手段：20042 轮换 loginkey 后重新取票，仍在同一份凭据里同步更新。
    try {
        const renewRaw = await callPcmgr(COMMAND_RENEW_KEY, guid, buildRenewRequest(credential), timeoutMs);
        const renewed = parseRenewResponse(renewRaw, credential);
        attempts.push({ name: 'renew-20042', ok: Boolean(renewed.newKey), code: renewed.code ?? null, interval: renewed.interval ?? null });
        if (renewed.newKey) {
            credential.loginKey = renewed.newKey;
            credential.renewedAt = Math.floor(Date.now() / 1000);
            if (renewed.interval) credential.renewInterval = renewed.interval;
            const providerData = (credential as any).providerData;
            if (providerData) {
                providerData.loginKey = renewed.newKey;
                providerData.renewedAt = credential.renewedAt;
                if (renewed.interval) providerData.renewInterval = renewed.interval;
            }
            buffer = await run('renewed-base');
            if (buffer) { logPcmgrAttempts(attempts); return buffer; }
            buffer = await run('renewed-authcode', { includeAuthCode: true, authCode: options.authCode || '' });
            if (buffer) { logPcmgrAttempts(attempts); return buffer; }
        }
    } catch (error: any) {
        attempts.push({
            name: 'renew-20042',
            ok: false,
            stage: error?.stage || null,
            code: error?.code ?? null,
            message: String(error?.message || error).slice(0, 120),
        });
    }
    writePcmgrDebug({ capturedAt: new Date().toISOString(), attempts });
    const firstFailure = attempts.find(item => !item.ok);
    const code = Number.isInteger(firstFailure?.code) ? firstFailure!.code : 0;
    throw new ChannelExchangeError('pcmgr', 'login_buffer', 'credential response rejected', code);
}

function readCredential(credential: ChannelCredential): PcmgrCredential {
    const data = credential.providerData || {};
    const accountId = validAccountId(data.accountId);
    if (!accountId || !data.loginKey) {
        throw new ChannelExchangeError('pcmgr', 'refresh_token', 'missing account credential');
    }
    return {
        accountId,
        loginKey: String(data.loginKey),
        clientGuid: hexGuid(String(data.clientGuid || '')),
        unionId: String(data.unionId || ''),
        nickname: String(data.nickname || ''),
        avatar: String(data.avatar || ''),
        renewedAt: Number(data.renewedAt) || Math.floor(Date.now() / 1000),
        renewInterval: Number(data.renewInterval) || 0,
    };
}

export const pcmgrChannel: ScanChannel = {
    id: 'pcmgr',
    label: '腾讯电脑管家',
    description: '微信扫码 · 长效密钥',
    hostAppId: HOST_APP_ID,
    canRefresh: true,

    buildOAuth(): OAuthSpec {
        const state = String(Math.floor(Math.random() * 900) + 100);
        const params = new URLSearchParams({
            appid: OAUTH_APP_ID,
            redirect_uri: OAUTH_REDIRECT,
            response_type: 'code',
            scope: 'snsapi_login,snsapi_runtime_pcsdk',
            state,
            self_redirect: 'true',
        });
        return { url: `https://open.weixin.qq.com/connect/qrconnect?${params.toString()}`, state };
    },

    async exchange(code: string, ctx: ExchangeContext): Promise<ChannelCredential> {
        const timeout = ctx.timeoutMs ?? 35_000;
        const guid = hexGuid();
        const credential = await exchangeCode(code, guid, timeout);
        const loginBuffer = await fetchBuffer(credential, timeout, { authCode: code });
        return {
            provider: 'pcmgr',
            // 管家以 accountId 区分账号；二维码回调不一定回传 bindAccount，用渠道前缀保证唯一。
            openid: `pcmgr:${credential.accountId}`,
            unionid: credential.unionId,
            nickname: credential.nickname,
            loginBuffer,
            accessToken: credential.loginKey,
            refreshToken: credential.loginKey,
            loginType: 'WX',
            expiresIn: credential.renewInterval || 59 * 86400,
            expiresAt: (credential.renewedAt + (credential.renewInterval || 59 * 86400)) * 1000,
            observedAt: Date.now(),
            hostAppId: HOST_APP_ID,
            providerData: {
                accountId: credential.accountId,
                loginKey: credential.loginKey,
                clientGuid: credential.clientGuid,
                unionId: credential.unionId,
                nickname: credential.nickname,
                avatar: credential.avatar,
                renewedAt: credential.renewedAt,
                renewInterval: credential.renewInterval,
            },
        };
    },

    async refresh(credential: ChannelCredential, ctx: RefreshContext): Promise<ChannelCredential> {
        const timeout = ctx.timeoutMs ?? 35_000;
        const current = readCredential(credential);
        const raw = await callPcmgr(COMMAND_RENEW_KEY, Buffer.from(current.clientGuid, 'hex'), buildRenewRequest(current), timeout);
        const fields = readTopLevel(raw, 'refresh_token');
        const result = fields.get(1)?.int ?? 0;
        if (result !== 0) {
            throw new ChannelExchangeError('pcmgr', 'refresh_token', 'renewal rejected', Number(BigInt.asIntN(32, BigInt(result))));
        }
        const responseAccountId = fields.get(3)?.big ?? (fields.get(3)?.int !== undefined ? BigInt(fields.get(3)!.int!) : 0n);
        if ((fields.get(2)?.int ?? 0) !== 2 || responseAccountId !== BigInt(current.accountId)) {
            throw new ChannelExchangeError('pcmgr', 'refresh_token', 'renewal identity mismatch');
        }
        const newKey = fields.get(4)?.bytes?.toString() || '';
        const interval = fields.get(5)?.int || 0;
        if (!newKey || interval < 1 || interval > 0x7fffffff) {
            throw new ChannelExchangeError('pcmgr', 'refresh_token', 'renewal response invalid');
        }
        const rotated: ChannelCredential = {
            ...credential,
            accessToken: newKey,
            refreshToken: newKey,
            expiresIn: interval,
            expiresAt: (Math.floor(Date.now() / 1000) + interval) * 1000,
            observedAt: Date.now(),
            providerData: {
                ...(credential.providerData || {}),
                loginKey: newKey,
                renewInterval: interval,
                renewedAt: Math.floor(Date.now() / 1000),
            },
        };
        if (ctx.onRotated) await ctx.onRotated(rotated);
        // 20042 只轮换密钥，票据必须重新取一次。
        const loginBuffer = await fetchBuffer({ ...current, loginKey: newKey, providerData: rotated.providerData } as PcmgrCredential, timeout);
        return { ...rotated, loginBuffer, hostAppId: HOST_APP_ID };
    },
};
