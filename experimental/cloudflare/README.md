# Cloudflare Workers + Chromium WebSocket 实验

**状态：可做本地连通性测试的原型，不是经过安全审计或流量识别评估的成品。尚未部署到 Cloudflare 账号。**

这个目录独立于原有 C++ 构建。为避免先编译、改造完整 Chromium，首版采用 **Node.js 本地 SOCKS5 + Playwright 控制独立 Chrome/Chromium 进程**。对外 WebSocket 由真正的浏览器建立，Node 只做本地桥接。

```text
应用 --SOCKS5h--> 127.0.0.1:1080（Node）
                          |
                    本机独立 Chrome
                          |
                   HTTPS / WebSocket
                          |
                    Cloudflare Worker
                          |
                   允许的公网 TCP 目标
```

不是“给原版 naive 加一个服务器地址”：**原版 NaïveProxy 客户端和现有 NaïveProxy 服务端均不兼容这个实验协议。** 本次没有删除或改动其 C++ 实现。

## 已实现

- 真实浏览器网络栈建立 WebSocket；不伪造 Chrome 请求头或关闭证书校验。
- 服务端正常首页、同源 Origin 校验、首条消息鉴权；令牌不放 URL、子协议或访问日志。
- 显式、精确匹配的域名与端口白名单；**默认拒绝所有目标**。
- 通过 Cloudflare DNS-over-HTTPS 查询 A 记录，拒绝私有/常见特殊用途地址，连接固定的已检查 IPv4，避免检查后再次解析造成 DNS rebinding。原目标的 TLS/SNI 仍由隧道里的应用负责。
- 双向二进制记录、前 8 条数据记录各填充 0–255 字节随机数据。
- 每方向最多一条未确认记录（stop-and-wait），写入下游后 ACK；最大数据记录 16 KiB。
- TCP 半关闭、断开清理、握手超时；每方向 64 MiB、空闲 60 秒、总时长 5 分钟的会话限制。
- 本地 SOCKS 仅绑定 `127.0.0.1`，最多 32 个并发连接，仅支持域名 CONNECT。

## 重要边界

1. **真实 Chrome 网络栈 ≠ 普通 Chrome 浏览行为。** Playwright/headless 启动参数、WebSocket 使用方式、长期上下行比例和连接频率等仍可能不同。本实现没有测量 TLS/HTTP 指纹的一致程度。
2. 固定分块、显式 ACK、填充策略和一条 TCP 对应一条 WebSocket 都可能产生新特征。填充只是一项待验证实验，**不宣称已经降低可区分性**，也不继承原 NaïveProxy 的 HTTP/2 CONNECT、连接复用、RST_STREAM 等行为。
3. stop-and-wait 会将每方向吞吐约束在一条数据记录/往返时间级别。高延迟链路明显慢；后续应在测量之后考虑有界滑动窗口，不能简单移除背压。
4. Cloudflare 终止外层 TLS，能看到认证、目标和隧道内容；目标应用仍应使用端到端 HTTPS。DNS 查询也会向 Cloudflare 暴露目标域名。
5. 只支持 TCP、域名目标和 IPv4 出站；不支持 UDP、QUIC 转发、IP 字面量、任意公网开放代理。外层是否使用 HTTP/1.1 或其他 WebSocket 承载由 Chrome 与 Cloudflare 协商，不能承诺 HTTP/2/3。
6. Workers TCP sockets 有平台限制（包括 Cloudflare IP 目标等），**一些网站即使加入白名单也可能无法连接**。本原型不尝试绕过平台限制。部署前核对当前 Cloudflare TCP sockets 文档、使用政策、套餐和计费。
7. Origin 不是认证凭证，普通首页也不能保证抗主动探测。令牌是可重放的 bearer secret；请使用随机令牌并定期轮换。令牌校验采用固定长度摘要比较，但不保证 JavaScript 严格常量时间执行。
8. 32 并发上限只约束这个本地客户端，不是 Worker 全局限流。公开部署前需自行配置边缘限流、配额和监控；升级前的未认证请求和大消息仍会消耗平台资源。代码不主动记录流量，不代表 Cloudflare 平台完全无日志。
9. 本地无认证 SOCKS 可被同一台机器上的其他进程访问。不要转发到公网、LAN，也不要对外开放 Chrome 调试接口。浏览器内存中会存在令牌；Worker 页面及账号必须可信。

## 部署 Worker

需要 Node.js 22+、npm，以及你自己的 Cloudflare 账号。以下操作在**你本地终端**进行，账号授权交给 Wrangler 官方登录流程；不要把凭证发到聊天里。

```bash
cd experimental/cloudflare
npm ci
npm test
npm run check
npx wrangler login
```

编辑 `wrangler.jsonc` 的白名单。域名使用小写 ASCII/punycode，不带协议、路径或尾点；每个域名都精确匹配，不会自动包含子域名。例如仅测试你自己控制、具有公网 IPv4 的站点：

```json
"ALLOWED_HOSTS": "origin.your-domain.com,static.your-domain.com",
"ALLOWED_PORTS": "443"
```

保持最小白名单，不要改成通配或默认放行。页面的资源、重定向涉及其他域名时，只有明确加入白名单的目标才能通过。允许的端口和域名是笛卡尔积，并非按域名分别配置。

在本地生成一个随机令牌（例如 32 个随机字节的 64 位十六进制文本），存入密码管理器：

```bash
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
npx wrangler secret put TUNNEL_TOKEN
npm run deploy
```

`secret put` 提示时输入令牌。令牌长度需为 32–256 字符，长度检查不能替代随机性。不要写入 `wrangler.jsonc`、Git 或命令行参数。建议先部署专用测试 Worker，不要覆盖已有服务。

记下部署返回的 HTTPS origin，例如 `https://naive-websocket-experiment.<subdomain>.workers.dev`，也可以绑定你控制的专用域名。此处不承诺 workers.dev 域名在你的网络可达。

## 启动本地客户端

安装并保持 Chrome 更新。`playwright-core` 不会自动下载浏览器；默认使用已安装的 Google Chrome，可通过 `CHROME_PATH` 指向本机 Chrome/Chromium 可执行文件。

```bash
cd experimental/cloudflare
npm ci
export WORKER_ORIGIN='https://你的-Worker-域名'
# Bash：隐藏输入，不把令牌直接写进 shell history。
read -rsp 'Tunnel token: ' TUNNEL_TOKEN; echo
export TUNNEL_TOKEN
# 如果不是标准安装的 Chrome：
# export CHROME_PATH='/完整路径/到/chrome'
npm start
```

可选变量：

| 变量 | 默认值 | 用途 |
|---|---|---|
| `WORKER_ORIGIN` | 无 | 必填，纯 HTTPS origin，不带路径/query/凭证 |
| `TUNNEL_TOKEN` | 无 | 与 Worker secret 相同 |
| `CHROME_PATH` | 系统 Chrome channel | 浏览器可执行文件 |
| `SOCKS_PORT` | `1080` | 本地端口；绑定地址始终是 `127.0.0.1` |
| `CHROME_NO_SANDBOX` | 不设置 | 仅隔离测试容器可显式设 `1`；日常不要关闭沙箱 |

Chrome 使用临时独立 profile，不读取日常浏览器的 Cookie/插件，不启用远程调试 TCP 端口。必须信任 Worker 的代码；不要把 `WORKER_ORIGIN` 指向不受你控制的服务。

测试时将域名替换为白名单内、你控制且平台允许连接的实际站点：

```bash
curl --proxy socks5h://127.0.0.1:1080 https://origin.your-domain.com/
```

必须使用 `socks5h`（域名交给代理端解析），不能先在本地解析为 IP。浏览器或其他软件也需启用 SOCKS 远程 DNS。按 Ctrl+C 停止客户端。

## 测试与验证范围

```bash
npm ci
npm test                  # 协议/安全策略/背压/SOCKS/TCP 生命周期 + workerd 路由
npm run check             # Worker 本地打包，不部署
CHROME_PATH='/path/to/chrome' npm run test:browser
```

浏览器集成测试使用本地 HTTP/WebSocket 测试夹具与本地 TCP 服务，验证真实 Chromium、超过 256 KiB 的随机数据、SOCKS 流水线、服务端提前发送 banner 及半关闭后回包。**它不验证公网 TLS 指纹、Cloudflare 线上 TCP 出站或实际网络可达性。** 未指定 `CHROME_PATH` 时此测试明确标记为跳过。

`test/worker.test.mjs` 使用实际 workerd 测试首页、404、Origin 和错误令牌断开，不会连接公网目标。GitHub Actions 为这个目录单独运行测试，不改变原项目 Chromium 构建工作流。

排错顺序：浏览器能否单独启动 → HTTPS 首页是否正常且无跨域重定向 → 双方令牌 → SOCKS 端口占用 → 精确域名/端口白名单 → 目标是否有公网 IPv4、是否受 Workers TCP 限制。客户端只输出通用错误，避免意外记录密钥和目标。

## 实验协议 v1

- 同源 `GET /tunnel`，标准 WebSocket 升级；不使用 URL 中的凭证。
- 首条消息是 JSON 文本：`{ "version": 1, "token": "…", "host": "…", "port": 443 }`。服务端鉴权、解析并连通目标后回复 `{ "version": 1, "ready": true }`。
- 此后每条 WebSocket 二进制消息恰好包含一条记录：

```text
类型 u8 | 数据长度 u16 大端 | 填充长度 u8 | 数据 | 填充
```

类型 `0=DATA`（1–16384 字节），`1=FIN`，`2=ACK`；FIN/ACK 不含数据和填充。每方向前 8 条 DATA 填充 0–255 随机字节，不计首条 JSON 握手。

每方向最多一条 DATA/FIN 等待 ACK。接收方完成下游 write/half-close 后才发 ACK。两方向 FIN 都完成并确认后关闭 WebSocket；错误或配额耗尽则立即清理整个会话。协议不支持恢复、跨连接多路复用、UDP、自动重试或自动回退；故障会中断当前 TCP 流。

## 后续优先级

1. 先在自己的 Cloudflare 账号和授权目标上验证 DNS 与出站 TCP 限制，确认实际可用范围。
2. 对照相同 Chrome 版本的正常网页/WebSocket、原 NaïveProxy，采集握手、包长、时序、吞吐和内存数据；抓包可能含敏感信息，不要默认提交到仓库。
3. 基于结果评估有界滑动窗口、连接复用、缓冲合并和可选填充；同时测试是否反而更容易区分。
4. 只有在传输稳定、收益明确后，再评估直接接入原 C++ 客户端，消除 Playwright/CDP 桥接开销。
