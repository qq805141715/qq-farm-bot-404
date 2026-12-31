#!/usr/bin/env bash
set -euo pipefail

cd /app
token_file=/app/napcat-auth/token
mkdir -p "$(dirname "$token_file")"
if [[ -n "${NAPCAT_SHARED_TOKEN:-}" ]]; then
  umask 077
  printf '%s' "$NAPCAT_SHARED_TOKEN" | tr -d '\r\n' > "$token_file"
elif [[ ! -s "$token_file" ]]; then
  umask 077
  od -An -N32 -tx1 /dev/urandom | tr -d ' \n' > "$token_file"
fi
NAPCAT_TOKEN=$(tr -d '\r\n' < "$token_file")
export WEBUI_TOKEN="$NAPCAT_TOKEN"

if [[ ! -f /app/napcat/napcat.mjs ]]; then
  unzip -q /app/NapCat.Shell.zip -d /app/NapCat.Shell
  cp -rf /app/NapCat.Shell/* /app/napcat/
  rm -rf /app/NapCat.Shell
fi

config_dir=/app/napcat/config
mkdir -p "$config_dir"

# 保持 WebUI token 与共享 token 一致，并提高登录尝试上限，避免面板首次取码被限流。
# 必须在解压/复制 NapCat 模板之后生成，避免首次启动被镜像里的默认配置覆盖。
webui_config="$config_dir/webui.json"
if [[ -s "$webui_config" ]] && jq empty "$webui_config" 2>/dev/null; then
  jq --arg token "$NAPCAT_TOKEN" '.token = $token | .loginRate = 100' "$webui_config" > "$webui_config.tmp"
else
  jq -n --arg token "$NAPCAT_TOKEN" '{host: "0.0.0.0", prefix: "", port: 6099, token: $token, loginRate: 100}' > "$webui_config.tmp"
fi
mv "$webui_config.tmp" "$webui_config"
chmod 600 "$webui_config"

# 首次启动自动打开 OneBot HTTP 服务（端口 3000），供 qq-miniapp-auth 查询当前 QQ 会话。
onebot_config="$config_dir/onebot11.json"
if [[ ! -s "$onebot_config" ]] || ! jq empty "$onebot_config" 2>/dev/null; then
  jq -n --arg token "$NAPCAT_TOKEN" '{
    network: {
      httpServers: [{
        enable: true,
        host: "0.0.0.0",
        port: 3000,
        token: $token,
        enableCors: false,
        enableWebsocket: false
      }],
      httpClients: [],
      websocketServers: [],
      websocketClients: []
    }
  }' > "$onebot_config.tmp"
  mv "$onebot_config.tmp" "$onebot_config"
  chmod 600 "$onebot_config"
fi

rm -rf /app/napcat/plugins/qq-miniapp-openauth
mkdir -p /app/napcat/plugins
cp -a /opt/qq-farm-bot/qq-miniapp-openauth /app/napcat/plugins/

if ! grep -Fq '"qq-miniapp-openauth"' /app/napcat/napcat.mjs; then
  grep -Fq '"napcat-plugin-qce"' /app/napcat/napcat.mjs || {
    echo "NapCat plugin whitelist marker not found; selected image is incompatible" >&2
    exit 1
  }
  sed -i '0,/"napcat-plugin-qce"/s//"napcat-plugin-qce",\n  "qq-miniapp-openauth"/' /app/napcat/napcat.mjs
fi

plugin_config="$config_dir/plugins/qq-miniapp-openauth/config.json"
mkdir -p "$(dirname "$plugin_config")"

jq -n --arg token "$NAPCAT_TOKEN" '{token: $token}' > "$plugin_config.tmp"
mv "$plugin_config.tmp" "$plugin_config"
chmod 600 "$plugin_config"

plugins_config="$config_dir/plugins.json"
if [[ -s "$plugins_config" ]] && jq empty "$plugins_config" 2>/dev/null; then
  jq '. + {"qq-miniapp-openauth": true}' "$plugins_config" > "$plugins_config.tmp"
else
  jq -n '{"qq-miniapp-openauth": true}' > "$plugins_config.tmp"
fi
mv "$plugins_config.tmp" "$plugins_config"

exec bash /app/entrypoint.sh "$@"
