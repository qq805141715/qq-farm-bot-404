export {};
const fs = require('node:fs');

/**
 * Optional compatibility hook for the external qq-farm-guard service.
 *
 * The guard logs into the panel with an admin account stored in its own
 * config.json. After the multi-user upgrade that account lives in users.json,
 * so changing/renaming the guard's admin from the panel would otherwise break
 * the guard. Set QQ_FARM_GUARD_CONFIG to the guard config path to keep it in
 * sync (the file already stores the panel password in plain text with 0600).
 */
function syncGuardCredentials(
    oldUsername: string,
    updates: { newUsername?: string; newPassword?: string } = {},
): void {
    const configPath = String(process.env.QQ_FARM_GUARD_CONFIG || '').trim();
    if (!configPath) return;
    const from = String(oldUsername || '').trim();
    if (!from) return;
    try {
        const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        const guardUser = String(raw.adminUser || 'admin').trim() || 'admin';
        if (guardUser !== from) return;
        if (updates.newUsername && updates.newUsername !== from) {
            raw.adminUser = updates.newUsername;
        }
        if (updates.newPassword) {
            raw.adminPassword = updates.newPassword;
        }
        fs.writeFileSync(configPath, JSON.stringify(raw, null, 2), { encoding: 'utf8', mode: 0o600 });
    } catch (error: any) {
        console.error('同步 guard 配置失败:', error?.message || error);
    }
}

module.exports = { syncGuardCredentials };
