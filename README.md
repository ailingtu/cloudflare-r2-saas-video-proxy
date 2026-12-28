# Cloudflare R2 + SaaS O2O 视频分发加速方案

一套面向多账号合作方的 **零额外 CDN 费用、免 Cloudflare Enterprise、直接返回 HTTP 200（无 302）** 的 TikTok 视频高速分发方案。

适用场景：
- **存储方（合作方 / 账号 B）**：视频存放在自己的 Cloudflare R2 桶中；
- **平台方（灵途 / 账号 A）**：通过独立子域名（如 `https://v-partner.ailingtu.com/test.mp4`）对外提供视频直链，响应直接返回 **HTTP 200 / 206**（TikTok 拉取视频时不跟随 `302` 重定向）。

---

## 一、架构原理与实测性能

### 1.1 为什么原有方案慢？
- 合作方使用 Cloudflare for SaaS + Worker 转发 R2 视频，但响应头写死了 `Cache-Control: private, no-store`，导致 Cloudflare 原生边缘缓存完全不生效；
- 在 Worker 内部使用 `caches.default` 缓存 144MB 大文件，命中后视频正文**依然要经过 Worker 运行时转发**（受单流吞吐与 128MB 内存背压限制），实测命中反而比直读 R2 更慢（5.6 MB/s vs 12.4 MB/s）。

### 1.2 优化后链路（Cloudflare O2O 橙云边缘缓存 + Worker 零拷贝裸流透传）

```text
TikTok / 下载端
   │  GET https://v-partner.ailingtu.com/test.mp4
   ▼
┌──────────────────────────────────────────────────────────┐
│ 平台方 Cloudflare（账号 A：ailingtu.com）                  │
│  · CNAME: v-partner -> saas-origin.partner.com [橙云]    │
│  · Cache Rule: 匹配 .mp4，沿用源站 Cache-Control (1 天)   │
│                                                          │
│  ✅ 命中 (cf-cache-status: HIT)：                        │
│     直接由边缘吐出（113+ MB/s，65ms TTFB），不进对方 Worker │
└──────────────────────────┬───────────────────────────────┘
                           │ 仅首次冷拉 (MISS) 触发 O2O 回源
                           ▼
┌──────────────────────────────────────────────────────────┐
│ 合作方 Cloudflare（账号 B：partner.com）                   │
│  · Cloudflare for SaaS（自定义主机名 + 回退源）            │
│  · Workers 路由：saas-origin.partner.com/* + */*         │
│  · Worker 代码：无 caches.default，直接流式透传 R2         │
│    并返回 Cache-Control: public, max-age=86400           │
└──────────────────────────┬───────────────────────────────┘
                           │ R2 Binding（同账号零拷贝流）
                           ▼
             合作方美区 R2 桶（WNAM / ENAM）
```

### 1.3 真实服务器实测数据（美西服务器、同一 144MB 视频、LAX 节点）

| 架构 / 链接 | 轮次 | 缓存状态 | TTFB | 144MB 总耗时 | 吞吐速度 |
|---|---|---|---|---|---|
| **本方案（O2O 橙云缓存 + 纯 Worker 裸流 + 美区 R2）** | Run 1（冷拉） | `cf-cache-status: MISS` | **0.33s** | **5.45s** | **27.6 MB/s** |
| **本方案（O2O 橙云缓存 + 纯 Worker 裸流 + 美区 R2）** | Run 2（热拉） | **`cf-cache-status: HIT`** | **0.065s** | **1.33s** | **113.6 MB/s** |
| 基准对照（裸绑 R2 Custom Domain，无 Worker） | Run 1（冷拉） | `cf-cache-status: MISS` | 0.77s | 6.16s | 24.4 MB/s |
| 基准对照（裸绑 R2 Custom Domain，无 Worker） | Run 2（热拉） | `cf-cache-status: HIT` | 0.066s | 1.32s | 114.5 MB/s |
| 优化前现状（灰云 CNAME + Worker `caches.default` + `no-store`） | 已热命中 | 无 CF 缓存（仅 Worker 缓存） | 0.26s | 2.13s–27s | 5.6–70 MB/s（抖动大） |

> 结论：本方案冷拉、热拉性能与「裸绑 R2 自定义域」**完全打平**，热拉直达 **113+ MB/s（1.33 秒下完 144MB）**，且无需 Cloudflare Enterprise、无额外 CDN 流量费。

---

## 二、示例约定与角色分工

下文所有步骤统一用以下具体示例域名编写，**实际操作时按表格替换成你的真实值即可**：

| 角色 | 本文示例值 | 说明 |
|---|---|---|
| 合作方主域名 | `partner.com` | 合作方已托管在 Cloudflare 的域名 |
| 合作方回退源域名 | `saas-origin.partner.com` | 专用于 SaaS 回退源的子域名 |
| 合作方 Worker 名称 | `r2-video-proxy` | 负责零拷贝透传 R2 的 Worker |
| 灵途对外视频域名 | `v-partner.ailingtu.com` | 由灵途分配给该合作方的专属子域名 |
| 测试视频文件名 | `test.mp4` | 上传到合作方 R2 桶用于验收的 mp4 文件 |

**执行顺序总览（务必严格按顺序，顺序反了会触发控制台报错或 522）**：

| 阶段 | 执行方 | 操作内容 |
|---|---|---|
| 阶段 1 | **【合作方】** | 确认/创建美区 R2 桶 → 部署 Worker → 绑定 R2 桶 → 自检 `workers.dev` |
| 阶段 2 | **【合作方】** | 添加回退源 DNS → **先开通 Cloudflare for SaaS 并绑定回退源** |
| 阶段 3 | **【合作方】** | 到域名 **Workers 路由** 页面配置 4 条路由 → 自检回退源与原站点 |
| 阶段 4 | **【合作方】** | 添加自定义主机名 `v-partner.ailingtu.com`，把生成的 **3 条 TXT** 发给灵途 |
| 阶段 5 | **【灵途】** | 在 `ailingtu.com` 添加 3 条 TXT + 1 条**橙云** CNAME + 1 条 Cache Rule |
| 阶段 6 | **【双方】** | 等自定义主机名变绿 `Active` → 用验收脚本测 `MISS → HIT` |

---

## 三、详细操作步骤（零基础照做版）

### 阶段 1：【合作方】准备美区 R2 桶并部署 Worker

#### 1.1 确认 R2 桶位置（强烈建议美区）
1. 登录合作方 Cloudflare 控制台 → 左侧 **R2 对象存储**。
2. 新建或确认用于 TikTok 视频发布的 R2 桶：
   - **位置（Location）务必选择 `美国西部（WNAM）` 或 `美国东部（ENAM）`**。
   - 不要建在亚太（APAC）或欧洲（EU），否则 TikTok / 美西节点首次冷拉（MISS）跨洋回源首字节会多 200–300ms、速度慢数倍。
3. 文件命名建议带长随机 hash（如 `lt-1798621540-92c9f6012cfba00caabb0136fdaaf3281a76518560c0cb7e.mp4`），靠不可预测路径防盗刷，**不要**用 `Cache-Control: no-store`。

#### 1.2 创建并部署 Worker（两种方式二选一）
- **方式 A（最快，30 秒，网页操作）**：
  1. 左侧 **Workers 和 Pages → 创建 → 从 Hello World! 开始**，Worker 名称填 `r2-video-proxy` → 点 **部署**。
  2. 进到 `r2-video-proxy` 详情页 → **设置（Settings）→ 绑定（Bindings）→ 添加 → R2 存储桶**：
     - **变量名称**：填 `VIDEO_BUCKET`（必须与 [`src/index.js`](src/index.js) 中的 `env.VIDEO_BUCKET` 完全一致；否则访问会报 `500`）
     - **R2 存储桶**：选择 1.1 中的美区视频桶 → **保存**。
     - ⚠️ *页面顶部会弹出黄色提示框「更新您的 Wrangler 配置以应用这些更改」，网页部署方式**直接点 `×` 关掉**，无需理会。*
  3. 点右上角 **编辑代码**，将本仓库 [`src/index.js`](src/index.js) 全选复制粘贴覆盖 → 点 **部署**。

- **方式 B（连接 GitHub / Wrangler CLI 部署）**：
  1. Fork 本仓库，修改 [`wrangler.jsonc`](wrangler.jsonc) 中的 `bucket_name` 为你的 R2 桶名。
  2. 在 Cloudflare **Workers 和 Pages → 创建 → Connect GitHub** 选择仓库部署，或本机执行 `npx wrangler deploy`。

#### 1.3 自检 Worker 本身是否正常（必做）
往 R2 桶上传一个测试视频 `test.mp4`，访问 Worker 默认域名：
```bash
curl -sSI "https://r2-video-proxy.your-subdomain.workers.dev/test.mp4"
```
确认返回 **`HTTP/2 200`**，且响应头包含 **`cache-control: public, max-age=86400`**、**`accept-ranges: bytes`** 再进入下一步。

---

### 阶段 2：【合作方】添加回退源 DNS 并开通 Cloudflare for SaaS

> ⚠️ **关键顺序**：**必须先完成本阶段（配好回退源 DNS 并开通 SaaS），再去做阶段 3 的 Workers 路由！** 如果还没开通 SaaS 就去填 `*/*` 路由，Cloudflare 控制台输入框会直接标红拦截。

#### 2.1 添加回退源 DNS 记录
进入 `partner.com` 控制台 → **DNS → 记录 → 添加记录**：
- **类型**：`A`
- **名称**：`saas-origin`（完整域名即 `saas-origin.partner.com`）
- **IPv4 地址**：`192.0.2.1`（RFC 5737 占位 IP，流量由 Worker 接管，不会真的连到该 IP）
- **代理状态**：**已代理（橙色云朵 / Proxied）** ← **必须开橙云！**
- 点 **保存**。

#### 2.2 开通 Cloudflare for SaaS 并绑定回退源
进入 `partner.com` 控制台 → **SSL/TLS → 自定义主机名（Custom Hostnames）**：
1. 首次使用点击 **启用 Cloudflare for SaaS**（Free 套餐免费包含 100 个自定义主机名，需绑定支付方式用于身份校验，100 个以内 $0 扣费）。
2. 在 **回退源（Fallback Origin）** 输入框填入：`saas-origin.partner.com` → 点 **添加回退源**。
3. 刷新页面，等待「回退源状态」变为绿色 **有效（Active）**（通常 10–60 秒）。

---

### 阶段 3：【合作方】配置 Workers 路由（防 522 与防误伤核心步骤）

> ⚠️ **入口绝对不要走错！**
> 必须从 **`partner.com` 域名控制台 → 左侧菜单「Workers 路由（Workers Routes）」** 进入添加，**不要**在 `r2-video-proxy` Worker 详情页的「设置 → 域和路由」里加！
> - **原因**：Worker 详情页里的「域和路由」只能把路由绑给当前 Worker，**无法将 Worker 设为「无（禁用）」**；只有**域名控制台左侧的「Workers 路由」**页面才支持添加「禁用 Worker」的排除规则。

进入 **`partner.com` 控制台 → 左侧「Workers 路由（Workers Routes）」→ 添加路由**，按顺序添加以下 **4 条规则**：

| 序号 | 路由（Route） | Worker 下拉框怎么选 | 保存后列表显示 | 作用 |
|---|---|---|---|---|
| 1 | `partner.com/*` | **留空（不选 / 点下拉框右侧 `×` 清空）** | `Workers 已在此路由上禁用` | 保护主域名原业务不被拦截 |
| 2 | `*.partner.com/*` | **留空（不选 / 点下拉框右侧 `×` 清空）** | `Workers 已在此路由上禁用` | 保护其它所有子域名不被拦截 |
| 3 | `saas-origin.partner.com/*` | 选择 **`r2-video-proxy`** | `r2-video-proxy` | **放行回退源（O2O 防 522 关键！）** |
| 4 | `*/*` | 选择 **`r2-video-proxy`** | `r2-video-proxy` | 兜底接管外部自定义域名 `v-partner.ailingtu.com` |

> ⚠️ **为什么第 3 条 `saas-origin.partner.com/*` 绝对不能省？**
> 灵途侧开启 **O2O（橙云对橙云）** 转发到合作方时，Cloudflare 会按回退源域名匹配路由。如果只配了 `*.partner.com/* → 禁用` 和 `*/* → Worker`，**`saas-origin.partner.com` 会被 `*.partner.com/*` 禁用掉**，导致 `v-partner.ailingtu.com` 直接穿透打到 `192.0.2.1` 报 **522 超时**！加上更精确的第 3 条后，Cloudflare 按「最精确优先」放行回退源，同时其它子域名仍完全受第 2 条保护。

> 💡 **如果第 4 条 `*/*` 在网页输入框里仍标红无法保存**：
> 这是 Cloudflare 控制台前端的域名校验限制，确认前 3 条已在网页加好后，用 1 条官方 API 命令直接写入：
> ```bash
> curl -X POST "https://api.cloudflare.com/client/v4/zones/YOUR_ZONE_ID/workers/routes" \
>   -H "Authorization: Bearer YOUR_CF_API_TOKEN" \
>   -H "Content-Type: application/json" \
>   --data '{"pattern":"*/*","script":"r2-video-proxy"}'
> ```
> - `YOUR_ZONE_ID`：在 `partner.com` 概述页右下角复制；
> - `YOUR_CF_API_TOKEN`：右上角头像 → 我的个人资料 → API 令牌 → 创建自定义令牌（勾选 `区域 → Workers 路由 → 编辑`）。

#### 3.1 合作方自检（强烈建议，提前排除 522 与误伤）
```bash
# 1) 回退源必须返回 HTTP/2 200（若超时 522，检查第 3 条 saas-origin.partner.com/* 路由）
curl -sSI "https://saas-origin.partner.com/test.mp4"

# 2) 主域及原有子域名应保持原有服务正常（验证第 1、2 条排除规则生效）
curl -sSI "https://partner.com/"
```

---

### 阶段 4：【合作方】添加自定义主机名并导出验证 TXT

进入 `partner.com` 控制台 → **SSL/TLS → 自定义主机名 → 添加自定义主机名**：
1. **自定义主机名**：填 `v-partner.ailingtu.com`
2. **最低 TLS 版本**：默认即可（或选 `TLS 1.2`）
3. **证书类型**：选 **由 Cloudflare 提供**
4. **证书验证方法**：选 **TXT 验证（推荐）**
5. **自定义源服务器**：选 **默认源服务器**
6. 点 **添加自定义主机名**。

添加后点开列表中 `v-partner.ailingtu.com` 这一行，复制全部 **3 条 TXT 记录** 发给灵途运维（注意：**通常有 2 条同名的 `_acme-challenge` 记录，都要复制！**）：

| 记录类型 | 名称（Name） | 内容（Value） |
|---|---|---|
| 证书验证 TXT 1 | `_acme-challenge.v-partner.ailingtu.com` | `示例值1（以控制台实际生成为准）` |
| 证书验证 TXT 2 | `_acme-challenge.v-partner.ailingtu.com` | `示例值2（与值 1 不同！）` |
| 主机名预验证 TXT | `_cf-custom-hostname.v-partner.ailingtu.com` | `示例UUID（以控制台实际生成为准）` |

> 💡 此时页面顶部会显示红字 `custom hostname does not CNAME to this zone.`，这是正常的——等阶段 5 灵途配完 TXT 和 CNAME 后会自动消失并变绿 `Active`。

---

### 阶段 5：【灵途】配置 DNS、O2O 橙云与 Cache Rule

> ✅ **灵途侧无需写任何 Worker 代码**，全部在 `ailingtu.com` 控制台完成。

#### 5.1 添加 3 条 TXT 验证记录（`ailingtu.com` → DNS → 记录）
逐条添加合作方发来的 3 条 TXT 记录（类型均选 `TXT`）：
- ⚠️ **防呆提醒**：**名称** 填 `_acme-challenge.v-partner`（直接贴完整域名 `_acme-challenge.v-partner.ailingtu.com` 也可以，Cloudflare 会自动裁剪后缀），**内容** 填右边的值——**千万不要把右边的「值」贴进「名称」框里！**
  - 第 1 条：名称 `_acme-challenge.v-partner`，内容 `<值1>`
  - 第 2 条：名称 `_acme-challenge.v-partner`（同名第二条），内容 `<值2>`
  - 第 3 条：名称 `_cf-custom-hostname.v-partner`，内容 `<UUID 值>`

#### 5.2 添加橙云 CNAME（触发 O2O 边缘缓存）
在 `ailingtu.com` → **DNS → 记录 → 添加记录**：
- **类型**：`CNAME`
- **名称**：`v-partner`（对应 `v-partner.ailingtu.com`）
- **目标**：`saas-origin.partner.com`
- **代理状态**：**已代理（橙色云朵 / Proxied）** ← **必须是橙云！灰云不会走灵途边缘缓存**
- 点 **保存**。

等待 1–2 分钟后，由合作方在 `partner.com` → **SSL/TLS → 自定义主机名** 刷新，确认 **证书状态** 和 **主机名状态** 均变为绿色 **有效（Active）**。

#### 5.3 配置 Cache Rule（让 `.mp4` 在灵途边缘直接命中）
在 `ailingtu.com` → **缓存（Caching）→ Cache Rules → 创建规则**：
- **规则名称**：`cache-v-partner-mp4`
- **传入请求匹配时（自定义筛选表达式）**：
  - `主机名（Hostname）` `等于` `v-partner.ailingtu.com`
  - **And**
  - `URI 路径（URI Path）` `结尾为` `.mp4`
  - *(如果同域名还承载 `.mov` / `.jpg` / `.png` / `.webp` 封面或图文素材，用 `Or` 一并加上即可)*
- **缓存资格**：选 **符合缓存条件（Eligible for cache）**
- **边缘 TTL**：选 **如果存在则使用缓存控制标头（Use cache-control header if present）**
  - ✅ **不要选「忽略缓存控制标头」**：[`src/index.js`](src/index.js) 已对 `200/206` 返回 `public, max-age=86400`、对 `404` 返回 `no-store`，沿用源站标头既能把视频缓存 1 天，又能避免文件刚上传时的 `404` 被误缓存 1 天。
- 点 **部署**。

---

## 四、验收测试

在海外高带宽服务器（如美西服务器）运行本仓库提供的验收脚本：

```bash
bash scripts/verify-speed.sh "https://v-partner.ailingtu.com/test.mp4"
```

**合格标准**：
1. `HEAD` 请求返回 `HTTP/2 200`，带 `accept-ranges: bytes` 与 `cache-control: public, max-age=86400`（**绝不能出现 `no-store` / `private` / `302`**）；
2. **Run 1（冷拉）**：`cf-cache-status: MISS`，144MB 耗时通常在 **3–8 秒**（美区 R2）；
3. **Run 2（热拉）**：出现 **`cf-cache-status: HIT`** 且 **`age > 0`**，TTFB **< 100ms**，144MB 速度可达 **70–130 MB/s（1–2 秒）**。

---

## 五、高频踩坑与排障速查表

| 序号 | 现象 / 踩坑点 | 根因 | 解决办法 |
|---|---|---|---|
| 1 | 配 `*/*` 路由时网页输入框**标红不让保存** | 还没开通 Cloudflare for SaaS，或前端校验强制要求包含主域名 | **先**完成阶段 2（设好回退源并开通 SaaS）再配路由；若仍标红，用阶段 3 里的 `curl` 调 CF API 写入 `*/*` |
| 2 | 添加排除路由时**找不到「无（禁用 Worker）」选项** | 走错了入口，进到了 Worker 详情页的「设置 → 域和路由」 | 退出 Worker 详情页，改从 **`partner.com` 控制台 → 左侧「Workers 路由（Workers Routes）」** 添加，把 Worker 下拉框留空（点 `×` 清除）保存即可 |
| 3 | 证书已经 Active，但访问 `v-partner.ailingtu.com` **一直转圈 / 522 超时** | O2O 下 `*.partner.com/*` 禁用了 Worker，顺带把回退源 `saas-origin.partner.com` 也禁用了，请求打到 `192.0.2.1` | 在合作方 Workers 路由中补加精确放行规则 **`saas-origin.partner.com/* → r2-video-proxy`**，并用 `curl -sSI https://saas-origin.partner.com/test.mp4` 自检返回 `200` |
| 4 | 合作方添加自定义主机名后，一直提示 `Pending` 或验证不通过 | ① 把 TXT 的「值」贴错到「名称」框；② 漏掉了第二条同名 `_acme-challenge` TXT；③ 尚未添加 CNAME | 用 `dig +short TXT _acme-challenge.v-partner.ailingtu.com` 和 `_cf-custom-hostname.v-partner.ailingtu.com` 核对 3 条 TXT 全部一致，并确认已加橙云 CNAME |
| 5 | 连续下载两次都没有 `cf-cache-status: HIT`，响应头仍是 `no-store` | ① Worker 里未删 `private, no-store`；② 灵途 CNAME 误选成**灰云（仅 DNS）**；③ 未配 Cache Rule | 确认 Worker 返回 `Cache-Control: public, max-age=86400`、灵途 CNAME 为**橙云**、Cache Rule 已部署 |
| 6 | Worker 命中缓存反而比未命中更慢 | Worker 里手写了 `caches.default` 内部缓存，144MB 命中后仍穿过 Worker 转发 | 删除 Worker 内所有 `caches.default` / `response.clone()` 代码，直接使用 [`src/index.js`](src/index.js) 裸流透传 |
| 7 | 冷拉（MISS）TTFB 高达 300–400ms、速度慢 | 合作方 R2 桶建在亚太/欧洲，或 Worker 每次请求同步调了外部鉴权接口 | 将发布用 R2 桶迁至**美区（WNAM/ENAM）**；鉴权改为长随机路径，去掉下载时的同步外部 HTTP 调用 |
| 8 | 刚配好后**服务器上 `curl` 通了，但开发者本机浏览器打不开（报 `SSL_ERROR_SYSCALL`）** | 本机 Clash / Surge 等代理软件启用了 Fake-IP（`198.18.x.x`），缓存了配好前的失败解析，或 `ailingtu.com` 走了直连被 RST | 清除代理软件的 **Fake-IP / DNS 缓存**（或重启代理 / 切全局模式），浏览器刷新即可 |
| 9 | 刚点完保存立刻测试偶尔仍超时 | Cloudflare for SaaS 证书签发与路由全球同步需要 1–2 分钟 | 等待 1–2 分钟再测，先确认 `SSL/TLS → 自定义主机名` 两项状态均为绿色 `Active` |
| 10 | 能不能在 Worker 里验签后返回 `302` 跳到合作方 R2 域名？ | **不能** | TikTok `PULL_FROM_URL` 官方文档明确不跟随 `3xx` 重定向，返回 `3xx` 会被判为无效视频地址 |
