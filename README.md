# XPAX 反馈站

面向 [Nyanlight 知识星域](https://nyanlight.qd.je/) 的公开反馈 / 漏洞追踪平台（类似 Mojang 漏洞追踪器）：**提交 → 审核分级 → 复现确认 → 修复验证 → 关闭归档**。

界面采用 **One UI** 风格：浅灰蓝背景、大圆角白色卡片、胶囊分段标签、圆形图标与底部胶囊按钮，支持浅色 / 深色（跟随系统）。

## 功能

- **反馈对象**：提交时必须选择「小海的博客」或「Nyanlight 知识星域」；工单列表显示站点标签并可按站点筛选，详情页与审核面板同步展示。
- **首页**：蓝色渐变 Hero、累计工单 / 已修复 / 投票总数、七类反馈类别卡片、最新工单、网站状态速览。
- **工单列表**：搜索、按状态 / 分类筛选、最新 / 票数最高 / 最早排序。
- **工单详情**：编号、状态、优先级、报告人头像（自动取自登录账号）、描述 / 复现步骤 / 期望结果 / 环境信息、私密披露标识、审核结论横幅、表情反应、点赞（票数）、收藏、评论区、上下篇；管理员可改状态 / 精华 / 置顶 / 删除工单。
- **提交反馈**：登录后提交；分类选择、自动编号预览、草稿本地缓存；报告人昵称与头像自动采集自登录账号。
- **账号体系**
  - **USER 登录**：GitHub 一键登录（GitHub OAuth），自动采集 GitHub 昵称与头像并创建 USER 账号。
  - **管理员登录**：独立入口，用户名 + 密码。初始超级管理员默认 `admin`，密码来自环境变量 `ADMIN_PASSWORD`（默认 `nyanlight-admin-2027`）。
  - **绑定第三方账号**：登录后点右上角头像打开「我的」面板，可绑定 / 解绑 GitHub、Microsoft（USER 与管理员通用）；管理员绑定后可在管理员登录窗口用对应第三方账号一键进入后台。
  - **邀请码注册管理员**：后台「邀请码」生成，格式 5×5 共 25 位（每 5 位一组，字符集不含 `A` `D` `F` `0` `1`），一次性使用、用完失效，未使用的可撤销；注册入口在「管理员登录 → 邀请码注册」。
- **管理后台**：审核工单（审核结论 + 官方通知）、删除工单（关联评论一并删除）、邀请码管理、管理员与 GitHub 绑定管理。
- **网站状态**：服务端每 60 秒 ping 一次监控目标（默认 XPAX 自身、Nyanlight 知识星域、xiaohaiblog.dpdns.org），「状态」页显示在线状态、延迟、在线率与最近 30 次结果；可用 `MONITOR_TARGETS` 自定义。
- **反馈机制**：完整说明页（分类表、编号规则、状态流转、优先级、提交规范、安全披露、账号与邀请码、状态监控、生命周期）。

## 环境变量

见 `.env.example`，常用项：

| 变量 | 说明 |
|---|---|
| `GITHUB_TOKEN` / `GITHUB_REPO` / `GITHUB_BRANCH` / `GITHUB_DATA_PATH` | GitHub 存储（Contents API）；不配置时回退本地 `data/db.json` |
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` | 超级管理员账号密码（默认 `admin` / `nyanlight-admin-2027`） |
| `SESSION_SECRET` | 会话 Cookie 签名密钥（不填则由管理员密码派生） |
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` / `GITHUB_OAUTH_REDIRECT_URI` | GitHub OAuth；未配置时前端回退为本地昵称登录，便于调试 |
| `MONITOR_TARGETS` | 状态监控目标，格式 `名称=URL,名称=URL`；留空用默认 4 个站点 |
| `MONITOR_INTERVAL_SEC` | 监控间隔秒数，默认 60 |

### USER 登录方式

- **GitHub 一键登录**（`/api/auth/github/start?intent=user`）
- **Microsoft 一键登录**（`/api/auth/microsoft/start?intent=user`，Microsoft 身份平台 v2.0 + Graph，自动采集显示名与头像）
- **用户名密码注册 / 登录**：`POST /api/auth/register`、`POST /api/auth/login`

### Microsoft OAuth 配置

1. 打开 [Microsoft Entra 管理中心 → 应用注册 → 新注册](https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/CreateApplicationBlade)。
2. 受支持的账户类型选「任何组织目录中的账户和个人 Microsoft 账户」；重定向 URI 平台选 Web，填 `https://xpax.onrender.com/api/auth/microsoft/callback`。
3. 在「证书和密码」新建客户端密码，复制「值」。
4. 在 Render 环境变量填入 `MICROSOFT_CLIENT_ID`（应用程序(客户端) ID）、`MICROSOFT_CLIENT_SECRET`（密码值），可选 `MICROSOFT_TENANT`（默认 `common`），重新部署即可。

### GitHub OAuth 配置

1. 打开 [GitHub Developer settings → New OAuth App](https://github.com/settings/applications/new)。
2. 填写：Application name 随意；Homepage URL `https://xpax.onrender.com`；Authorization callback URL `https://xpax.onrender.com/api/auth/github/callback`，创建后生成 Client secret。
3. 在 Render 环境变量填入 `GITHUB_CLIENT_ID`、`GITHUB_CLIENT_SECRET`，重新部署即可启用 GitHub 一键登录与管理员绑定 GitHub。

## 快速开始

```bash
npm start            # http://localhost:3000 （默认使用 data/db.json）
```

### 部署到 Render

仓库已含 `render.yaml`：新建 Web Service 指向本仓库，Environment 填入 `GITHUB_TOKEN`、`GITHUB_REPO`（`ADMIN_PASSWORD`、`GITHUB_CLIENT_ID`、`GITHUB_CLIENT_SECRET` 按需）。

- Build Command：`npm install`
- Start Command：`npm start`
- Health Check Path：`/api/health`

## API 摘要

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/health` | 健康检查 |
| GET | `/api/bootstrap` | 工单 + 评论 + 统计 + 当前登录信息 + GitHub 登录是否启用 |
| GET | `/api/status` | 网站状态监控快照 |
| GET | `/api/auth/me` | 当前登录身份 |
| POST | `/api/auth/logout` | 退出登录 |
| GET | `/api/auth/github/start?intent=user\|admin\|bind` | 发起 GitHub 登录 / 管理员 GitHub 登录 / 管理员绑定 GitHub |
| GET | `/api/auth/github/callback` | GitHub OAuth 回调 |
| POST | `/api/auth/local` | 本地昵称登录（仅当 GitHub 登录未配置时可用） |
| POST | `/api/admin/login` | 管理员账号密码登录 |
| POST | `/api/admin/register` | 邀请码注册管理员 `{invite, username, password}` |
| GET / POST / DELETE | `/api/admin/invites[/:code]` | 列出 / 生成 / 撤销邀请码 |
| GET | `/api/admin/admins` | 管理员列表 |
| POST | `/api/admin/oauth/unbind` | 解绑当前管理员 GitHub |
| POST | `/api/reports` | 提交工单（需登录） |
| PATCH | `/api/reports/:id` | 管理员 `{set:{状态,优先级,精华,置顶}}`；登录用户 `{inc:{票数,收藏数}}`；浏览量匿名可加 |
| DELETE | `/api/reports/:id` | 管理员删除工单（连同评论） |
| POST | `/api/reports/:id/comments` | 发表评论（需登录；管理员评论标记为官方） |

## 目录结构

```
nyanlight-feedback/
├─ server.js            Node.js 服务（账号、GitHub OAuth、邀请码、工单、状态监控、GitHub/本地存储）
├─ package.json
├─ render.yaml          Render 部署配置
├─ .env.example
├─ data/db.json         数据文件（本地模式 / 初始空数据）
└─ frontend/
   ├─ index.html       One UI 风格单页应用
   └─ app.js           前端逻辑
```

---

✦ XPAX 反馈站 · Nyanlight 知识星域
