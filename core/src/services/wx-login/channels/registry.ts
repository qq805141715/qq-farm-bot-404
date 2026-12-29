import { appstoreChannel } from './appstore';
import { appstore2Channel } from './appstore2';
import { gameassistChannel } from './gameassist';
import { qbbrowserChannel } from './qbbrowser';
import { ldplayerChannel } from './ldplayer';
import { pcmgrChannel } from './pcmgr';
import type { ChannelId, ScanChannel } from './types';

const CHANNELS: Record<ChannelId, ScanChannel> = {
    appstore: appstoreChannel,
    appstore2: appstore2Channel,
    gameassist: gameassistChannel,
    qbbrowser: qbbrowserChannel,
    ldplayer: ldplayerChannel,
    pcmgr: pcmgrChannel,
};

/** 默认渠道：已修复的腾讯电脑管家（长效密钥，支持自动连回）。 */
const DEFAULT_CHANNEL: ChannelId = 'pcmgr';

/** 下拉展示顺序：默认渠道在前，其余可用渠道次之，停用渠道排在后面便于对照。 */
const CHANNEL_ORDER: ChannelId[] = ['pcmgr', 'appstore2', 'gameassist', 'ldplayer', 'qbbrowser'];

/**
 * 临时停用的渠道。
 * - appstore：旧应用宝不再作为可选渠道；代码保留用于既有 provider=appstore 凭据的刷新兼容。
 * - qbbrowser：PBProxy `WXAuth` 与后续 GetWxLoginBuffer 链路实测被拒，真实扫码同样失败。
 * - appstore2：应用宝类渠道只保留应用宝2。
 * - pcmgr：已修复 jprx accountId 精度、20138 请求头与多形态取票回退，正式开放并设为默认。
 */
const UNAVAILABLE: ChannelId[] = ['appstore', 'qbbrowser'];

export interface ChannelSummary {
    id: ChannelId;
    label: string;
    description: string;
    can_refresh: boolean;
    host_app_id: string;
    available: boolean;
}

function isChannelId(value: unknown): value is ChannelId {
    return typeof value === 'string' && Object.prototype.hasOwnProperty.call(CHANNELS, value);
}

export function getChannel(channelId?: unknown): ScanChannel {
    const configured = String(process.env.WX_SCAN_CHANNEL || '').trim().toLowerCase();
    if (isChannelId(channelId)) return CHANNELS[channelId];
    if (isChannelId(configured) && isChannelAvailable(configured)) return CHANNELS[configured];
    return CHANNELS[DEFAULT_CHANNEL];
}

/** 按展示顺序列出渠道，失效渠道标注 available=false 供前端置灰。 */
export function listChannels(): ChannelSummary[] {
    return CHANNEL_ORDER.map((id) => {
        const channel = CHANNELS[id];
        return {
            id,
            label: channel.label,
            description: channel.description,
            can_refresh: channel.canRefresh,
            host_app_id: channel.hostAppId,
            available: !UNAVAILABLE.includes(id),
        };
    });
}

/** 渠道是否仍可用于真实取码。路由与任务创建都以此为准，避免绕过前端直接调用失效渠道。 */
export function isChannelAvailable(channelId: unknown): boolean {
    return isChannelId(channelId) && !UNAVAILABLE.includes(channelId);
}

export function defaultChannel(): ChannelId {
    return getChannel().id;
}

export { CHANNELS };
