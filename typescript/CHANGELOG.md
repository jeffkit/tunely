# Changelog

本文件记录 tunely（typescript/ 包，npm: tunely）的显著变更。
格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)；
版本遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased]

## [0.6.0] - 2026-10-13

### Added

- **客户端支持 UDP 转发（协议 v2 `udp` 能力，对齐 py / rust）**：
  - auth 声明追加 `"udp"`（`CLIENT_CAPABILITIES`）；协商结果仍以
    `AuthOk.capabilities` 为准（缺字段 = 空集合，旧服务端不投递 UDP 流量）。
  - 控制面：收 `udp_open`（服务端 → 客户端）→ 建到 target(host:port) 的
    `dgram.Socket`（连接型，每会话一个）+ 起回包收发；`udp_close`（双向）
    结束会话。未协商连接收到 `udp_open` / `udp_close` → 防御性丢弃 + warning，
    连接不断。
  - 数据面：`0x03 = udp_data` 二进制帧（`[0x02][0x03][16B session_id][payload]`，
    一帧一报文不拼接，双向）。`framing.ts` 新增 `encodeUdpDataFrame` /
    `decodeUdpDataFrame` / `FRAME_TYPE_UDP_DATA`，与 tcp_data（0x01）帧类型互斥。
  - 回包路径：目标回包经发送串行链顺序回发 0x03 帧（一帧一报文），
    背压复用 WS 发送闸门；本地队列上限 64 条，队满丢包（UDP 有损语义，
    不积压内存）。
  - 清理路径：socket 错误（连接型 socket 的 ICMP 不可达在 `error` 事件上报）
    → 清理会话 + 回执 `udp_close(reason=socket error: …)`（幂等）；服务端
    `udp_close`（空闲超时回收）→ 关本地 socket、不回执；WS 断连 / `stop()` →
    全量清理（socket 不跨连接复用，重连后服务端以新 session_id 重建）。
  - wire 一致性：`spec/conformance/wire.json` 的 3 个 udp 场景
    （`udp_open_new_session` / `udp_close_with_reason` /
    `udp_close_without_reason`）补进 `protocol.conformance.test.ts`；
    0x03 帧与 py/rust 同已知向量（`00112233-4455-4677-8899-aabbccddeeff` +
    `"hi"`）。
- 新增测试：`client.test.ts` UDP 组（auth 声明、双向打流通、未协商门控、
  畸形帧/未知会话丢弃、服务端 udp_close、WS 断连全量清理、目标不可达回执、
  重复 udp_open 去重）；`framing.test.ts` udp_data 帧组。

### 不变

- HTTP 请求路径 / SSE / chunked_http 行为零改动；TCP 模式（0x01 帧）wire 不变。
- 未协商 udp 的连接行为与 0.5.0 一致（服务端不投递 UDP 流量，客户端无感知）。

## [0.5.0] - 2026-10-12

### Added

- **客户端出站支持 HTTP CONNECT 代理**（客户端 → server 的 WS 连接可经代理转发，
  跨境直连受限场景下可切更快的代理线路；与 rust 客户端 0.6.0 同规格）：
  - 配置面：`TunnelClientConfig.proxy`（SDK）；配置文件 `proxy = "http://host:port"`
    （`client.toml` 顶层字段，多隧道形态下全局共享）；环境变量回退
    `HTTPS_PROXY` / `https_proxy` / `ALL_PROXY` / `all_proxy`
    （wss:// 语义按 https 处理）；**优先级：配置 > env > 无**
    （注意与 TUNELY_* 的 CLI > env > file 顺序不同：站点级配置覆盖部署环境
    通用变量）。v1 不设 CLI 旗标。
  - 实现：新增依赖 `https-proxy-agent`——它与代理建 CONNECT 隧道后把隧道
    socket 交给 ws 库，对 ws:// 与 wss:// 目标均适用（wss 的 TLS 在隧道**内部**
    由 ws 的 https 模块完成，端到端加密不变）；选它而非 proxy-agent/global-agent：
    轻量零子依赖、仅做隧道建立、语义可预期。非法配置（SOCKS 等）在构造/
    解析期 fail fast，不进重连循环。
  - **v1 范围：仅 HTTP CONNECT 代理。SOCKS 明确不支持**；对代理本身走 TLS
    （`https://` 代理）与代理认证（userinfo）同样暂不支持，均有明确报错。
  - **作用域：proxy 只作用于「客户端 → server」的 WS 出站**；转发目标
    （target）的流量语义不变（HTTP/TCP 转发均不经代理）。
- 新模块 `src/proxy.ts`：`parseProxyUrl` / `validateProxy` / `proxyFromEnv` /
  `resolveProxy` / `serverHostPort` 公开导出（SDK 用户可复用），配置面与
  rust/src/proxy.rs、rust/src/config.rs 一致并有跨端键序锁定测试。
- 集成测试 `src/proxy.integration.test.ts`：本机 mock CONNECT 代理（Node http
  server 的 `connect` 事件）+ 真实 ws 服务端全环验证（客户端 → 代理 → 服务端
  → auth 成功；经代理的 tcp_connect/tcp_data 双向回声；代理只被连一次）。

### 不变

- 未配置 proxy 时连接路径行为不变（WebSocket 选项保持 `{ perMessageDeflate: true }`）。
- CLI 无新增旗标；`connect` 的输出仅在配置了代理时多一行「代理: …」。
