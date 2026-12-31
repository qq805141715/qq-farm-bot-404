# 后台在线更新

后台左侧菜单 **后台 → 在线更新** 可以直接检查并拉取 `qq805141715/qq-farm-bot-404` 的 `custom` 分支，显示当前提交、远端提交、落后提交数和提交标题，并一键更新。

面板进程本身不做 `git`/`docker` 构建；它只通过数据目录里的文件与宿主机更新脚本协作：

- `GET /api/update/status`：读取 `update-status.json`
- `POST /api/update/check`：写入 `update-check-request`
- `POST /api/update/apply`：写入 `update-request.json`

宿主机运行 `tools/online-update/qq-farm-online-update.py`，消费这些请求，拉取 GitHub 仓库变更，完成构建和重启，再把进度写回 `update-status.json`。面板里的「在线更新」卡片以及侧栏更新弹窗都读取同一份状态。

## 安装宿主机更新脚本

脚本需要 Python 3、`pnpm`（原生模式）或 Docker Compose（Docker 模式）、GitHub 网络访问；更新期间会短暂重启面板/容器。

以下命令以部署目录 `/opt/qq-farm-bot` 为例：

```bash
sudo install -m 755 tools/online-update/qq-farm-online-update.py /usr/local/bin/qq-farm-online-update.py
sudo install -m 644 tools/online-update/systemd/qq-farm-online-update.service \
               tools/online-update/systemd/qq-farm-online-update.timer \
               tools/online-update/systemd/qq-farm-online-update.path \
               /etc/systemd/system/
```

### 原生 Node / systemd 部署

新建 `/etc/qq-farm-online-update.env`：

```dotenv
UPDATE_REPO_DIR=/opt/qq-farm-bot
UPDATE_DATA_DIR=/opt/qq-farm-bot/core/data
UPDATE_MODE=native
UPDATE_SERVICE=qq-farm-bot
UPDATE_HEALTH_URL=http://127.0.0.1:3007/api/ping
# 定时检查时是否自动更新；0=只提示，1=定时自动更新。手动“检查更新”不会自动应用。
AUTO_APPLY=0
```

### Docker Compose 部署

宿主机需要有克隆下来的仓库目录和 Docker Compose；更新脚本会直接更新仓库目录里的文件，再执行 `docker compose -f <repo>/docker-compose.yml up -d --build`。写入数据卷路径可通过下面的命令获取：

```bash
docker volume inspect qq-farm-data --format '{{.Mountpoint}}'
```

```dotenv
UPDATE_REPO_DIR=/opt/qq-farm-bot
UPDATE_DATA_DIR=/var/lib/docker/volumes/qq-farm-data/_data
UPDATE_MODE=docker
UPDATE_COMPOSE_FILE=/opt/qq-farm-bot/docker-compose.yml
UPDATE_HEALTH_URL=http://127.0.0.1:3007/api/ping
AUTO_APPLY=0
```

Docker 命名卷的实际挂载路径可能不是默认路径，请把 `UPDATE_DATA_DIR` 与 `qq-farm-online-update.path` 里的两个路径都改为实际值。

### 启用

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now qq-farm-online-update.timer qq-farm-online-update.path
sudo systemctl start qq-farm-online-update.service
```

启动后刷新面板，进入 **后台 → 在线更新** 即可看到当前版本与最新版本。

## 可选环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `UPDATE_REPO` | `qq805141715/qq-farm-bot-404` | GitHub 仓库 |
| `UPDATE_BRANCH` | `custom` | 要拉取的分支 |
| `UPDATE_REPO_DIR` | `/opt/qq-farm-bot` | 部署目录 |
| `UPDATE_DATA_DIR` | 原生 `core/data` / Docker 命名卷挂载点 | 面板数据目录（共享状态/请求文件） |
| `UPDATE_MODE` | `native` | `native` 用 pnpm+systemd 构建重启，`docker` 用 Docker Compose 重建 |
| `UPDATE_HEALTH_URL` | `http://127.0.0.1:3007/api/ping` | 更新后健康检查地址 |
| `AUTO_APPLY` | `0` | 仅定时/无人值守检查发现更新时自动应用；手动“检查更新”仍需点击“一键更新” |
| `GITHUB_TOKEN` | 空 | 可选；GitHub API 限流时使用 |

## 失败与回滚

- 检查失败或没有找到 `.deployed-commit` / `.git` 当前版本标记时，只写失败状态，不改源码。
- 更新前会备份本次涉及的源码文件；下载、构建、重启或健康检查失败时恢复旧源码，并尽力重新构建/重启旧版本。
- 变更文件达到 GitHub 比较接口的 300 文件上限时会拒绝自动应用，提示手动更新。
- 更新成功后写入部署目录 `.deployed-commit`（以及状态文件），下次检查以它作为当前版本。
- 日志：`journalctl -u qq-farm-online-update.service`。

## 安全说明

- 更新接口都要求管理员/超级管理员登录，普通用户无法触发。
- 宿主机脚本只通过 GitHub API / jsDelivr 下载仓库文件，不执行更新内容里的脚本；只运行固定的 pnpm / systemctl / docker compose 命令。
- `GITHUB_TOKEN` 只保存在宿主机环境文件，不要提交到仓库。
