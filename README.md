# Nyanlight 反馈星域 · 反馈 / 漏洞追踪平台

面向 [Nyanlight 知识星域](https://nyanlight.qd.je/) 的公开反馈平台，类似 Mojang 漏洞追踪器：**提交 → 审核分级 → 复现确认 → 修复验证 → 关闭归档**。
界面采用 **Material Design 3 Expressive（MD3E）** 风格：大圆角、有机形状、星域渐变、弹性动效、明暗高对比配色。

> 本机制在社区原《问题反馈》分类法基础上补全：七类分类、编号规则、状态流转、优先级 SLO、投票升级、安全类私密披露。

---

## 功能

- **首页**：星域 Hero、累计工单 / 已修复 / 投票总数、七类分类星球卡片、最新工单、处理流程。
- **工单列表**：按状态 / 分类筛选、搜索、最新 / 最早 / 票数最高排序。
- **工单详情**：编号、状态、优先级、报告人、时间与阅读量、描述 / 复现步骤 / 期望结果 / 环境信息、私密披露标识、审核结论横幅（是否修复）、表情反应、点赞（票数）、收藏、上下篇、评论区。
- **提交反馈**：分类卡片、自动生成编号预览、标题 / 优先级 / 报告人 / 描述 / 复现步骤 / 期望结果 / 环境 / 联系方式 / 是否公开；表单草稿本地缓存。
- **角色切换**：页头可切换 USER / 管理员；USER 仅能提交、投票、收藏、评论；管理员可更新状态、设为精华 / 置顶。
- **审核面板（管理员）**：按状态筛选工单，选择审核结论并发送官方通知（自动以「官方」身份发布评论并更新状态）；工单详情顶部展示是否修复的结论横幅。
- **反馈机制**：完整机制说明页（分类表、编号规则、状态流转、优先级、提交规范、安全披露、角色与审核、生命周期）。

## 反馈机制（v1.0）

### 分类

| 代码 | 名称 | 适用范围 | 默认优先级 | 响应时限 | 可见性 |
|---|---|---|---|---|---|
| AVE | 想法 | 功能建议、体验优化、内容提案 | P3 | 7 日内评审 | 公开 |
| BVE | 严重问题 | 核心功能不可用、数据错误、大面积异常 | P1 | 24 小时内确认 | 公开 |
| CVE | 非严重问题 | 局部异常、样式瑕疵、偶发小故障 | P2 | 3 个工作日内 | 公开 |
| DVE | 严重重大安全事故 | 数据泄露、账户越权、服务整体中断 | P0 | 2 小时内响应 | 私密 |
| EVE | 严重后端安全事故 | 接口越权、注入、密钥或配置泄露 | P0 | 2 小时内响应 | 私密 |
| FVE | 严重前端安全事故 | XSS、CSRF、敏感信息在前端暴露 | P0 | 2 小时内响应 | 私密 |
| GVE | 上游 / 提供商问题 | Render、Cloudflare 等第三方引发的问题 | P0 / P1 | 4 小时内同步上游 | 公开（脱敏） |

### 编号规则

`[类别]VE[年两位]-[月]-[日]`，同日同类多条时追加 `-2`、`-3`……

- `AVE27-1-1` = 2027 年 1 月 1 日第 1 条「想法」反馈
- `BVE27-1-1-2` = 同日第 2 条「严重问题」

### 状态流转

`待审核 → 已确认 → 处理中 → 已修复 → 已关闭`
旁路：`无法复现` / `重复反馈` / `不予处理`（须在评论说明原因，重复反馈需指向原工单编号）。

### 优先级与升级

- P0 紧急（安全事故 / 服务不可用 / 数据丢失）：立即响应、专人跟进
- P1 高：7 日内给出修复版本
- P2 中：排入下一迭代
- P3 低：定期评审
- 票数 ≥ 10 提升一级；≥ 30 直接进入 P0 评审。

### 安全披露

DVE / EVE / FVE / GVE 默认**私密披露**：修复前不公开利用细节，页面显示脱敏提示；公开区禁止发布 PoC、密钥或他人隐私。

---

## 技术栈

- **Node.js ≥ 18**，零第三方依赖（只用内置 `http` / `fs` / `crypto` / `fetch`）
- 前端：单页原生 HTML + CSS + JS（`frontend/index.html`、`frontend/app.js`）
- 存储：**GitHub 仓库 + GitHub Token**（Contents API），未配置时自动回退本地 `data/db.json`

## 快速开始

```bash
cd nyanlight-feedback
npm start            # http://localhost:3000 （默认使用 data/db.json）
```

### 接入 GitHub 存储（Token）

数据通过 GitHub Contents API 存放在指定仓库的 JSON 文件中，**Token 只在服务端环境变量中，不会下发到浏览器**。

1. 创建一个 GitHub **Personal Access Token**（Fine-grained）：权限只需目标仓库的 **Contents: Read and write**。
2. 复制 `.env.example` 为 `.env` 并填写：

```bash
PORT=3000
GITHUB_TOKEN=github_pat_xxx
GITHUB_REPO=yourname/nyanlight-feedback-data
GITHUB_BRANCH=main
GITHUB_DATA_PATH=data/db.json
```

3. 启动服务后，在控制台会看到：

```
[nyanlight-feedback] storage: github (yourname/nyanlight-feedback-data/data/db.json@main)
```

> 注意：不要把 `.env` 提交进仓库（已加入 `.gitignore`）。仓库里只需放一个空的或初始的 `data/db.json`（服务首次读取 404 会自动创建）。也可以直接把 `GITHUB_REPO` 指向本代码仓库、`GITHUB_DATA_PATH` 用默认 `data/db.json`。

### 部署到 Render（推荐）

仓库已含 `render.yaml`，Render 新建 Web Service 指向本仓库后，在 Environment 中填入 `GITHUB_TOKEN`、`GITHUB_REPO`（`GITHUB_BRANCH` / `GITHUB_DATA_PATH` 已带默认值）：

- Build Command：`npm install`（无依赖，可留空）
- Start Command：`npm start`

## API

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/health` | 健康检查，返回当前存储模式 |
| GET | `/api/bootstrap` | 全量工单 + 评论 + 统计 |
| GET | `/api/stats` | 统计 `{total, fixed, votes}` |
| POST | `/api/reports` | 创建工单（服务端生成编号 / `_id` / 时间） |
| PATCH | `/api/reports/:id` | `{set: {状态, 优先级, 精华, 置顶}}` 或 `{inc: {票数, 浏览量, 收藏数}}` |
| POST | `/api/reports/:id/comments` | 发表评论 `{作者, 内容}` |

## 目录结构

```
nyanlight-feedback/
├─ server.js            Node.js 服务 + GitHub / 本地存储适配
├─ package.json
├─ render.yaml          Render 部署配置
├─ .env.example
├─ data/db.json         种子数据（本地模式 / 初始数据）
└─ frontend/
   ├─ index.html       MD3E 风格单页应用
   └─ app.js           前端逻辑
```

## 线上访问

部署后可在 Render 分配的域名访问；也可以把链接挂到 Nyanlight 知识星域导航中。

---

✦ Nyanlight · 让知识连接彼此 · 让星光照亮前行
