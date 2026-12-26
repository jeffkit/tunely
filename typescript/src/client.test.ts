/**
 * Tunely TypeScript Client 单元测试
 *
 * 测试内容：
 * - 请求头清理逻辑（hop-by-hop headers 移除）
 * - 指数退避计算逻辑
 * - 连接状态管理（consecutiveRejectCount 重置）
 * - onDisconnect 在正常关闭时触发（Bug Fix 回归测试）
 */

import { EventEmitter } from 'events';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

// ================================================================
// Mock WebSocket — 用于 TunnelClient 集成测试
// vi.mock 会被 vitest 自动提升到文件顶部，在 import 之前执行
// ================================================================

class MockWebSocket extends EventEmitter {
  // TCP 模式的发送路径会检查 readyState === OPEN(1)
  readyState = 1;
  // WS 发送背压路径会检查该字段（超阈值时暂缓发送）
  bufferedAmount = 0;
  send = vi.fn();
  // close() 触发 close 事件，模拟连接被关闭（本端或对端）
  close = vi.fn(function (this: MockWebSocket) {
    this.emit('close');
  });
  // terminate() 硬断（keepalive 超时路径），同样触发 close 事件
  terminate = vi.fn(function (this: MockWebSocket) {
    this.emit('close');
  });
}

vi.mock('ws', () => ({
  // 静态常量 OPEN 供 client.ts 的 readyState 检查使用
  default: Object.assign(vi.fn(() => new MockWebSocket()), { OPEN: 1 }),
}));

/**
 * 提取并测试 header 清理逻辑
 * (与 client.ts handleRequest 中的逻辑一致)
 */
function cleanHeaders(headers: Record<string, string>): Record<string, string> {
  const cleanedHeaders: Record<string, string> = {};
  const skipHeaders = new Set([
    'host', 'connection', 'keep-alive', 'transfer-encoding',
    'te', 'trailer', 'upgrade', 'proxy-authorization',
    'proxy-connection',
  ]);
  for (const [key, value] of Object.entries(headers)) {
    if (!skipHeaders.has(key.toLowerCase())) {
      cleanedHeaders[key] = value;
    }
  }
  return cleanedHeaders;
}

/**
 * 提取并测试指数退避计算逻辑
 * (与 client.ts connect 中的逻辑一致)
 */
function calculateBackoffDelay(
  baseInterval: number,
  reconnectCount: number,
  consecutiveRejectCount: number,
): { minDelay: number; maxDelay: number; } {
  const backoffFactor = Math.min(reconnectCount + consecutiveRejectCount, 8);
  const maxDelayLimit = 300000; // 5 minutes max
  const delay = Math.min(baseInterval * Math.pow(2, backoffFactor - 1), maxDelayLimit);
  // Jitter range: delay * 0.8 to delay * 1.2
  return {
    minDelay: Math.round(delay * 0.8),
    maxDelay: Math.round(delay * 1.2),
  };
}

describe('normalizePath（@-SSRF 路径拼接防护）', () => {
  it('should prefix path starting with @ so it cannot rewrite URL authority', () => {
    expect(normalizePath('@evil/x')).toBe('/@evil/x');
  });

  it('should keep absolute path unchanged', () => {
    expect(normalizePath('/ok')).toBe('/ok');
  });

  it('should map empty path to root', () => {
    expect(normalizePath('')).toBe('/');
  });
});

describe('Header Cleaning', () => {
  it('should remove hop-by-hop headers', () => {
    const input = {
      'Host': 'example.com',
      'Connection': 'keep-alive',
      'Content-Type': 'application/json',
      'Authorization': 'Bearer token123',
      'Transfer-Encoding': 'chunked',
      'Keep-Alive': 'timeout=5',
    };

    const cleaned = cleanHeaders(input);

    expect(cleaned).not.toHaveProperty('Host');
    expect(cleaned).not.toHaveProperty('Connection');
    expect(cleaned).not.toHaveProperty('Transfer-Encoding');
    expect(cleaned).not.toHaveProperty('Keep-Alive');
    expect(cleaned).toHaveProperty('Content-Type', 'application/json');
    expect(cleaned).toHaveProperty('Authorization', 'Bearer token123');
  });

  it('should handle case-insensitive header names', () => {
    const input = {
      'host': 'example.com',
      'HOST': 'example.com',
      'Host': 'example.com',
      'content-type': 'text/plain',
    };

    const cleaned = cleanHeaders(input);

    expect(cleaned).not.toHaveProperty('host');
    expect(cleaned).not.toHaveProperty('HOST');
    expect(cleaned).not.toHaveProperty('Host');
    expect(cleaned).toHaveProperty('content-type', 'text/plain');
  });

  it('should remove all proxy-related headers', () => {
    const input = {
      'Proxy-Authorization': 'Basic abc123',
      'Proxy-Connection': 'keep-alive',
      'X-Custom-Header': 'value',
    };

    const cleaned = cleanHeaders(input);

    expect(cleaned).not.toHaveProperty('Proxy-Authorization');
    expect(cleaned).not.toHaveProperty('Proxy-Connection');
    expect(cleaned).toHaveProperty('X-Custom-Header', 'value');
  });

  it('should return empty object for all-hop-by-hop headers', () => {
    const input = {
      'Host': 'example.com',
      'Connection': 'keep-alive',
    };

    const cleaned = cleanHeaders(input);
    expect(Object.keys(cleaned)).toHaveLength(0);
  });

  it('should pass through empty headers', () => {
    expect(cleanHeaders({})).toEqual({});
  });

  it('should preserve all non-hop-by-hop headers', () => {
    const input = {
      'Content-Type': 'application/json',
      'Accept': 'text/html',
      'X-Request-Id': 'abc-123',
      'Cache-Control': 'no-cache',
    };

    const cleaned = cleanHeaders(input);
    expect(cleaned).toEqual(input);
  });
});

describe('Exponential Backoff', () => {
  const baseInterval = 5000; // 5 seconds

  it('should start with base interval on first attempt', () => {
    const { minDelay, maxDelay } = calculateBackoffDelay(baseInterval, 1, 0);
    // Factor = min(1, 8) = 1, delay = 5000 * 2^0 = 5000
    expect(minDelay).toBe(4000); // 5000 * 0.8
    expect(maxDelay).toBe(6000); // 5000 * 1.2
  });

  it('should double delay on each reconnect', () => {
    const d1 = calculateBackoffDelay(baseInterval, 1, 0);
    const d2 = calculateBackoffDelay(baseInterval, 2, 0);
    const d3 = calculateBackoffDelay(baseInterval, 3, 0);

    // Factor 1: 5000*1 = 5000
    // Factor 2: 5000*2 = 10000
    // Factor 3: 5000*4 = 20000
    expect(d1.minDelay).toBe(4000);
    expect(d2.minDelay).toBe(8000);
    expect(d3.minDelay).toBe(16000);
  });

  it('should cap at 5 minutes (300000ms)', () => {
    // Factor 8 = max: 5000 * 2^7 = 640000, capped to 300000
    const { minDelay, maxDelay } = calculateBackoffDelay(baseInterval, 8, 0);
    expect(minDelay).toBe(240000); // 300000 * 0.8
    expect(maxDelay).toBe(360000); // 300000 * 1.2
  });

  it('should cap backoff factor at 8', () => {
    const d8 = calculateBackoffDelay(baseInterval, 8, 0);
    const d10 = calculateBackoffDelay(baseInterval, 10, 0);
    const d100 = calculateBackoffDelay(baseInterval, 100, 0);

    // All should have the same delay since factor is capped at 8
    expect(d8.minDelay).toBe(d10.minDelay);
    expect(d8.maxDelay).toBe(d100.maxDelay);
  });

  it('should accumulate reject count with reconnect count', () => {
    // reconnect=2 + reject=3 = factor 5
    const combined = calculateBackoffDelay(baseInterval, 2, 3);
    const equivalent = calculateBackoffDelay(baseInterval, 5, 0);

    expect(combined.minDelay).toBe(equivalent.minDelay);
    expect(combined.maxDelay).toBe(equivalent.maxDelay);
  });

  it('should handle zero reconnect count', () => {
    const { minDelay, maxDelay } = calculateBackoffDelay(baseInterval, 0, 0);
    // Factor = min(0, 8) = 0, delay = 5000 * 2^(-1) = 2500
    expect(minDelay).toBe(2000); // 2500 * 0.8
    expect(maxDelay).toBe(3000); // 2500 * 1.2
  });

  it('should increase delay for consecutive rejections', () => {
    const noReject = calculateBackoffDelay(baseInterval, 1, 0);
    const withReject = calculateBackoffDelay(baseInterval, 1, 2);

    // Factor 1 vs Factor 3: reject adds to backoff
    expect(withReject.minDelay).toBeGreaterThan(noReject.minDelay);
  });
});

// ================================================================
// Bug Fix 回归测试：onDisconnect 在 WebSocket 正常关闭时应当触发
//
// 【原始 Bug】
// ws.on('close') 处理函数只调用了 resolve()，没有调用 onDisconnect。
// 导致 tunnelService.status.connected 永远停留在 true，
// Desktop UI 会持续显示"已连接"和旧的 connectedAt 时间戳，
// 即使底层 WebSocket 已断开，也不会触发重连状态更新。
//
// 【修复】
// ws.on('close') 中检查 wasConnected，如果之前已建立连接则触发 onDisconnect。
// ================================================================

import { TunnelClient, normalizePath } from './client.js';

/** 辅助：创建真实 TunnelClient 并获取底层 MockWebSocket 实例 */
async function createConnectedClient(): Promise<{
  client: TunnelClient;
  mockWs: MockWebSocket;
  runPromise: Promise<void>;
  disconnectSpy: ReturnType<typeof vi.fn>;
  connectSpy: ReturnType<typeof vi.fn>;
}> {
  const WebSocketMock = vi.mocked((await import('ws')).default);
  let mockWs!: MockWebSocket;

  // 第一次 new WebSocket() 返回可控实例；第二次（重连）调用 close() 退出
  WebSocketMock.mockImplementationOnce(() => {
    mockWs = new MockWebSocket();
    return mockWs as any;
  }).mockImplementation(() => {
    const ws = new MockWebSocket();
    // 让第二次连接立即收到 close，使 run() 循环退出（stop 后不再重连）
    Promise.resolve().then(() => ws.emit('close'));
    return ws as any;
  });

  const client = new TunnelClient({
    serverUrl: 'ws://test-server',
    token: 'test-token',
    targetUrl: 'http://localhost:3000',
    reconnectInterval: 100,
  });

  const disconnectSpy = vi.fn();
  const connectSpy = vi.fn();
  client.on('onDisconnect', disconnectSpy);
  client.on('onConnect', connectSpy);

  const runPromise = client.run();

  // 等待 WebSocket 实例被创建并附上事件监听器
  await new Promise((r) => setImmediate(r));

  // 模拟服务端发送 AUTH_OK，触发 onConnect
  mockWs.emit(
    'message',
    Buffer.from(
      JSON.stringify({ type: 'auth_ok', domain: 'test-domain', tunnel_id: 'tid-001' })
    )
  );

  await new Promise((r) => setImmediate(r));

  return { client, mockWs, runPromise, disconnectSpy, connectSpy };
}

describe('TunnelClient - onDisconnect Bug Fix（回归测试）', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('AUTH_OK 后服务端正常关闭连接，应触发 onDisconnect', async () => {
    // ✅ 验证修复：正常 close 路径（resolve）也应调用 onDisconnect
    const { client, mockWs, runPromise, disconnectSpy, connectSpy } =
      await createConnectedClient();

    // 确认已建立连接
    expect(connectSpy).toHaveBeenCalledWith('test-domain');

    // 服务端关闭 WebSocket（正常关闭，不是 error）
    mockWs.emit('close');

    // 停止客户端（阻止无限重连）
    client.stop();
    await runPromise.catch(() => {});

    // 修复后：即使是 clean close 也必须触发 onDisconnect
    expect(disconnectSpy).toHaveBeenCalledTimes(1);
  });

  it('连接建立前 close，不应触发 onDisconnect（wasConnected 守卫）', async () => {
    // ✅ 验证守卫逻辑：close 在 AUTH_OK 之前发生，不应误触发 onDisconnect
    const WebSocketMock = vi.mocked((await import('ws')).default);
    let mockWs!: MockWebSocket;

    WebSocketMock.mockImplementationOnce(() => {
      mockWs = new MockWebSocket();
      return mockWs as any;
    });

    const client = new TunnelClient({
      serverUrl: 'ws://test-server',
      token: 'test-token',
      targetUrl: 'http://localhost:3000',
    });

    const disconnectSpy = vi.fn();
    client.on('onDisconnect', disconnectSpy);

    const runPromise = client.run();
    await new Promise((r) => setImmediate(r));

    // 尚未收到 AUTH_OK，直接关闭（从未 connected）
    mockWs.emit('close');

    client.stop();
    await runPromise.catch(() => {});

    // 未建立连接，onDisconnect 不应触发
    expect(disconnectSpy).not.toHaveBeenCalled();
  });

  it('WebSocket error 触发的断开，仍应触发 onDisconnect（原有路径不受影响）', async () => {
    // ✅ 验证兼容性：error → reject → catch 路径依然工作
    const WebSocketMock = vi.mocked((await import('ws')).default);
    let mockWs!: MockWebSocket;

    WebSocketMock.mockImplementationOnce(() => {
      mockWs = new MockWebSocket();
      return mockWs as any;
    }).mockImplementation(() => {
      const ws = new MockWebSocket();
      Promise.resolve().then(() => ws.emit('close'));
      return ws as any;
    });

    const client = new TunnelClient({
      serverUrl: 'ws://test-server',
      token: 'test-token',
      targetUrl: 'http://localhost:3000',
      reconnectInterval: 100,
    });

    const disconnectSpy = vi.fn();
    client.on('onDisconnect', disconnectSpy);

    const runPromise = client.run();
    await new Promise((r) => setImmediate(r));

    // 先建立连接
    mockWs.emit(
      'message',
      Buffer.from(JSON.stringify({ type: 'auth_ok', domain: 'test-domain', tunnel_id: 'tid-001' }))
    );
    await new Promise((r) => setImmediate(r));

    // 触发 error（原有的 reject 路径）
    mockWs.emit('error', new Error('connection reset'));
    // error 后 ws 库通常也会 close，模拟之
    mockWs.emit('close');

    client.stop();
    await runPromise.catch(() => {});

    // F12 修复后：error 路径与 close 路径去重，已认证断开恰好触发一次
    expect(disconnectSpy).toHaveBeenCalledTimes(1);
  });

  it('已认证连接断开后 onDisconnect 恰好触发一次（F12 单次回归）', async () => {
    // 不立即 stop()：先让 run 循环走完「close → resolve → 成功分支」，
    // 覆盖 close handler 与 run 循环可能各触发一次的双重触发路径
    const { client, mockWs, runPromise, disconnectSpy, connectSpy } =
      await createConnectedClient();

    expect(connectSpy).toHaveBeenCalledWith('test-domain');

    mockWs.emit('close');
    // 多等几拍，让 run 循环的成功分支（曾无条件再触发一次的路径）执行完
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(disconnectSpy).toHaveBeenCalledTimes(1);

    client.stop();
    await runPromise.catch(() => {});
    // 停止与重连等待后计数不变：整个断开过程恰好一次
    expect(disconnectSpy).toHaveBeenCalledTimes(1);
  });
});

// ================================================================
// WebSocket 构造选项：permessage-deflate
// 服务端（uvicorn/websockets）默认开启压缩，客户端需显式启用才能协商成功
// ================================================================

describe('TunnelClient - WebSocket 构造选项', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('构造 WebSocket 时第二参数应包含 perMessageDeflate: true', async () => {
    const WebSocketMock = vi.mocked((await import('ws')).default);
    let mockWs!: MockWebSocket;

    WebSocketMock.mockImplementationOnce(() => {
      mockWs = new MockWebSocket();
      return mockWs as any;
    }).mockImplementation(() => {
      const ws = new MockWebSocket();
      Promise.resolve().then(() => ws.emit('close'));
      return ws as any;
    });

    const client = new TunnelClient({
      serverUrl: 'ws://test-server',
      token: 'test-token',
      targetUrl: 'http://localhost:3000',
      reconnectInterval: 100,
    });

    const runPromise = client.run();
    await new Promise((r) => setImmediate(r));
    client.stop();
    await runPromise.catch(() => {});

    // 构造函数被调用，且第二参数精确为 { perMessageDeflate: true }
    expect(WebSocketMock).toHaveBeenCalled();
    const calls = WebSocketMock.mock.calls as unknown as unknown[][];
    expect(calls.length).toBeGreaterThanOrEqual(1);
    const [url, options] = calls[0];
    expect(url).toBe('ws://test-server');
    expect(options).toEqual({ perMessageDeflate: true });
  });
});

// ================================================================
// TCP 隧道模式（tcp_connect / tcp_data / tcp_close）
//
// WebSocket 侧沿用 MockWebSocket，本地目标侧用 Node 内置 net
// 启动真实回环服务，端到端验证转发语义（对应 issue #1 验收标准）。
// ================================================================

import * as net from 'net';

/** 启动临时 TCP 服务（127.0.0.1 随机端口），返回实际端口与连接跟踪 */
async function startTcpServer(
  onData: (data: Buffer, socket: net.Socket) => void
): Promise<{
  server: net.Server;
  port: number;
  connections: net.Socket[];
  closedCount: () => number;
}> {
  const connections: net.Socket[] = [];
  let closed = 0;
  const server = net.createServer((socket) => {
    connections.push(socket);
    socket.on('close', () => closed++);
    socket.on('data', (data) => onData(data, socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  return {
    server,
    port,
    connections,
    closedCount: () => closed,
  };
}

function closeServer(server: net.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

/** 轮询直到 fn() 为真或超时，避免脆弱的固定 sleep */
async function waitUntil(fn: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!fn()) {
    if (Date.now() > deadline) throw new Error('waitUntil 超时');
    await new Promise((r) => setTimeout(r, 10));
  }
}

function sentMessages(mockWs: MockWebSocket): any[] {
  return (mockWs.send.mock.calls as unknown[][])
    .filter((args) => typeof args[0] === 'string')
    .map((args) => JSON.parse(args[0] as string));
}

function sentOf(mockWs: MockWebSocket, type: string, connId?: string): any[] {
  return sentMessages(mockWs).filter(
    (m) => m.type === type && (connId === undefined || m.conn_id === connId)
  );
}

/** 按 request id 过滤（response/stream_* 消息用 id 关联，而非 conn_id） */
function sentOfId(mockWs: MockWebSocket, type: string, id: string): any[] {
  return sentMessages(mockWs).filter((m) => m.type === type && m.id === id);
}

/** 创建 targetUrl 指向指定地址的已连接客户端（TCP/HTTP 测试专用） */
async function createTcpTestClient(
  targetUrl: string,
  authOkExtras: Record<string, unknown> = {},
  configExtras: Record<string, unknown> = {}
): Promise<{
  client: TunnelClient;
  mockWs: MockWebSocket;
  runPromise: Promise<void>;
}> {
  const WebSocketMock = vi.mocked((await import('ws')).default);
  let mockWs!: MockWebSocket;

  WebSocketMock.mockImplementationOnce(() => {
    mockWs = new MockWebSocket();
    return mockWs as any;
  }).mockImplementation(() => {
    const ws = new MockWebSocket();
    Promise.resolve().then(() => ws.emit('close'));
    return ws as any;
  });

  const client = new TunnelClient({
    serverUrl: 'ws://test-server',
    token: 'test-token',
    targetUrl,
    reconnectInterval: 100,
    ...configExtras,
  });

  const runPromise = client.run();
  await new Promise((r) => setImmediate(r));

  mockWs.emit(
    'message',
    Buffer.from(
      JSON.stringify({ type: 'auth_ok', domain: 'test-domain', tunnel_id: 'tid', ...authOkExtras })
    )
  );
  await new Promise((r) => setImmediate(r));

  return { client, mockWs, runPromise };
}

describe('TunnelClient - TCP 隧道模式', () => {
  let disposables: Array<() => Promise<void> | void>;

  beforeEach(() => {
    disposables = [];
  });

  afterEach(async () => {
    // 逆序清理：先停客户端再关服务，防止 socket 挂住事件循环
    for (const dispose of [...disposables].reverse()) {
      await dispose();
    }
    vi.clearAllMocks();
  });

  function trackClient(client: TunnelClient, runPromise: Promise<void>): void {
    disposables.push(async () => {
      client.stop();
      await runPromise.catch(() => {});
    });
  }

  it('tcp_connect 建立连接并双向转发数据，sequence 递增', async () => {
    const { server, port, connections } = await startTcpServer((data, socket) =>
      socket.write(data)
    );
    disposables.push(() => closeServer(server));

    const { client, mockWs, runPromise } = await createTcpTestClient(
      `http://127.0.0.1:${port}`
    );
    trackClient(client, runPromise);

    const connId = 'conn-echo';
    mockWs.emit(
      'message',
      Buffer.from(JSON.stringify({ type: 'tcp_connect', conn_id: connId }))
    );

    // 客户端已建立到目标的连接，且目标侧看到连接到达
    await waitUntil(() => connections.length === 1);
    await waitUntil(() => (client as any).tcpConnections.has(connId));

    // 模拟服务端下发数据。TCP 是字节流，连续写入可能被合并成一次 data 事件，
    // 因此逐段发送：等前一段回声到达后再发下一段，保证回声按段可分。
    const payload1 = Buffer.from('hello tcp');
    mockWs.emit(
      'message',
      Buffer.from(
        JSON.stringify({ type: 'tcp_data', conn_id: connId, data: payload1.toString('base64'), sequence: 0 })
      )
    );
    await waitUntil(() => sentOf(mockWs, 'tcp_data', connId).length >= 1);

    const payload2 = Buffer.from('你好，隧道');
    mockWs.emit(
      'message',
      Buffer.from(
        JSON.stringify({ type: 'tcp_data', conn_id: connId, data: payload2.toString('base64'), sequence: 1 })
      )
    );

    // 回环服务原样返回 → 客户端应发出两条 base64 tcp_data，sequence 0/1
    await waitUntil(() => sentOf(mockWs, 'tcp_data', connId).length >= 2);
    const chunks = sentOf(mockWs, 'tcp_data', connId);
    expect(Buffer.from(chunks[0].data, 'base64').equals(payload1)).toBe(true);
    expect(Buffer.from(chunks[1].data, 'base64').equals(payload2)).toBe(true);
    expect(chunks[0].sequence).toBe(0);
    expect(chunks[1].sequence).toBe(1);

    // 连接健康：不应有任何 tcp_close
    expect(sentOf(mockWs, 'tcp_close', connId)).toHaveLength(0);
  });

  it('字节级保真：HTTP 请求的 Host/Origin 等原始字节透传不改写', async () => {
    const responseBody = Buffer.from(
      'HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 17\r\n\r\nhello-from-target'
    );
    let received = Buffer.alloc(0);
    const { server, port, connections } = await startTcpServer((data, socket) => {
      received = Buffer.concat([received, data]);
      socket.write(responseBody);
    });
    disposables.push(() => closeServer(server));

    const { client, mockWs, runPromise } = await createTcpTestClient(
      `http://127.0.0.1:${port}`
    );
    trackClient(client, runPromise);

    const connId = 'conn-bytes';
    mockWs.emit(
      'message',
      Buffer.from(JSON.stringify({ type: 'tcp_connect', conn_id: connId }))
    );
    await waitUntil(() => connections.length === 1);

    // 原始 HTTP 报文（含 Host / Origin），TCP 模式必须原样到达目标
    const requestBytes = Buffer.from(
      'GET / HTTP/1.1\r\nHost: my-host.example.com\r\nOrigin: https://origin.example\r\n\r\n'
    );
    mockWs.emit(
      'message',
      Buffer.from(
        JSON.stringify({ type: 'tcp_data', conn_id: connId, data: requestBytes.toString('base64') })
      )
    );

    await waitUntil(() => received.length >= requestBytes.length);
    expect(received.equals(requestBytes)).toBe(true);

    await waitUntil(() => sentOf(mockWs, 'tcp_data', connId).length >= 1);
    const got = Buffer.from(sentOf(mockWs, 'tcp_data', connId)[0].data, 'base64');
    expect(got.equals(responseBody)).toBe(true);
  });

  it('目标侧断开连接：恰好回执一个 tcp_close（幂等），并从映射中移除', async () => {
    const { server, port, connections } = await startTcpServer((data, socket) =>
      socket.write(data)
    );
    disposables.push(() => closeServer(server));

    const { client, mockWs, runPromise } = await createTcpTestClient(
      `http://127.0.0.1:${port}`
    );
    trackClient(client, runPromise);

    const connId = 'conn-close';
    mockWs.emit(
      'message',
      Buffer.from(JSON.stringify({ type: 'tcp_connect', conn_id: connId }))
    );
    await waitUntil(() => connections.length === 1);

    // 目标侧强制断开 → 客户端 error/close 事件都会触发，但只能回执一个 tcp_close
    connections[0].destroy();

    await waitUntil(() => sentOf(mockWs, 'tcp_close', connId).length >= 1);
    // 再等一拍，确认没有重复回执
    await new Promise((r) => setTimeout(r, 50));
    expect(sentOf(mockWs, 'tcp_close', connId)).toHaveLength(1);
    expect((client as any).tcpConnections.has(connId)).toBe(false);
  });

  it('服务端发起 tcp_close：销毁本地连接且不回执', async () => {
    const { server, port, connections, closedCount } = await startTcpServer((data, socket) =>
      socket.write(data)
    );
    disposables.push(() => closeServer(server));

    const { client, mockWs, runPromise } = await createTcpTestClient(
      `http://127.0.0.1:${port}`
    );
    trackClient(client, runPromise);

    const connId = 'conn-server-close';
    mockWs.emit(
      'message',
      Buffer.from(JSON.stringify({ type: 'tcp_connect', conn_id: connId }))
    );
    await waitUntil(() => connections.length === 1);

    mockWs.emit(
      'message',
      Buffer.from(JSON.stringify({ type: 'tcp_close', conn_id: connId }))
    );

    // 本地 socket 被销毁 → 目标侧看到连接关闭
    await waitUntil(() => (client as any).tcpConnections.size === 0);
    await waitUntil(() => closedCount() === 1);
    // 不应向服务端回执 tcp_close
    await new Promise((r) => setTimeout(r, 50));
    expect(sentOf(mockWs, 'tcp_close', connId)).toHaveLength(0);
  });

  it('并发连接互不串扰', async () => {
    const { server, port, connections } = await startTcpServer((data, socket) =>
      socket.write(data)
    );
    disposables.push(() => closeServer(server));

    const { client, mockWs, runPromise } = await createTcpTestClient(
      `http://127.0.0.1:${port}`
    );
    trackClient(client, runPromise);

    const connA = 'conn-a';
    const connB = 'conn-b';
    for (const connId of [connA, connB]) {
      mockWs.emit(
        'message',
        Buffer.from(JSON.stringify({ type: 'tcp_connect', conn_id: connId }))
      );
    }
    await waitUntil(() => connections.length === 2);
    await waitUntil(
      () =>
        (client as any).tcpConnections.has(connA) && (client as any).tcpConnections.has(connB)
    );

    // 交错下发各自的数据
    const payloadA = Buffer.from('AAAA-data-for-a');
    const payloadB = Buffer.from('BBBB-data-for-b');
    mockWs.emit(
      'message',
      Buffer.from(JSON.stringify({ type: 'tcp_data', conn_id: connA, data: payloadA.toString('base64') }))
    );
    mockWs.emit(
      'message',
      Buffer.from(JSON.stringify({ type: 'tcp_data', conn_id: connB, data: payloadB.toString('base64') }))
    );

    await waitUntil(
      () =>
        sentOf(mockWs, 'tcp_data', connA).length >= 1 &&
        sentOf(mockWs, 'tcp_data', connB).length >= 1
    );

    // 各连接只收到自己的数据，echo 的 conn_id 正确回带
    expect(
      Buffer.from(sentOf(mockWs, 'tcp_data', connA)[0].data, 'base64').equals(payloadA)
    ).toBe(true);
    expect(
      Buffer.from(sentOf(mockWs, 'tcp_data', connB)[0].data, 'base64').equals(payloadB)
    ).toBe(true);
    // 两条连接的 sequence 各自从 0 开始
    expect(sentOf(mockWs, 'tcp_data', connA)[0].sequence).toBe(0);
    expect(sentOf(mockWs, 'tcp_data', connB)[0].sequence).toBe(0);
  });

  it('目标端口拒绝连接：及时回执带 error 的 tcp_close 而非挂起', async () => {
    // 先分配一个端口再释放，制造一个确定拒绝连接的端口
    const tempServer = net.createServer();
    await new Promise<void>((resolve) => tempServer.listen(0, '127.0.0.1', resolve));
    const closedPort = (tempServer.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => tempServer.close(() => resolve()));

    const { client, mockWs, runPromise } = await createTcpTestClient(
      `http://127.0.0.1:${closedPort}`
    );
    trackClient(client, runPromise);

    const connId = 'conn-refused';
    mockWs.emit(
      'message',
      Buffer.from(JSON.stringify({ type: 'tcp_connect', conn_id: connId }))
    );

    await waitUntil(() => sentOf(mockWs, 'tcp_close', connId).length >= 1);
    const closeMsg = sentOf(mockWs, 'tcp_close', connId)[0];
    expect(closeMsg.error).toContain('ECONNREFUSED');
    // 失败连接应从映射中移除，不泄漏
    await waitUntil(() => (client as any).tcpConnections.size === 0);
  });

  it('WebSocket 断开：丢弃全部本地 TCP 连接，无 socket 泄漏', async () => {
    const { server, port, connections, closedCount } = await startTcpServer((data, socket) =>
      socket.write(data)
    );
    disposables.push(() => closeServer(server));

    const { client, mockWs, runPromise } = await createTcpTestClient(
      `http://127.0.0.1:${port}`
    );
    trackClient(client, runPromise);

    for (const connId of ['conn-ws-1', 'conn-ws-2']) {
      mockWs.emit(
        'message',
        Buffer.from(JSON.stringify({ type: 'tcp_connect', conn_id: connId }))
      );
    }
    await waitUntil(() => connections.length === 2);

    // WebSocket 断开（服务端重启/网络故障）→ 本地连接全部销毁
    mockWs.emit('close');

    await waitUntil(() => closedCount() === 2);
    await waitUntil(() => (client as any).tcpConnections.size === 0);
  });
});


// ================================================================
// 发送背压（F: 发送端无界缓冲）
// - WS：bufferedAmount 超过 4MB 阈值时暂缓发送，回落或连接关闭后收敛
// - 本地 socket：write() 返回 false 时等待 'drain' 再继续
// ================================================================

describe('TunnelClient - 发送背压', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('ws.bufferedAmount 超阈值时暂缓发送，回落后恢复（WS 背压）', async () => {
    const { client, mockWs, runPromise } = await createConnectedClient();
    try {
      // 出站缓冲超过 4MB 阈值
      mockWs.bufferedAmount = 4 * 1024 * 1024 + 1;

      // 服务端 ping → 客户端应回 pong，但因背压暂缓
      mockWs.emit('message', Buffer.from(JSON.stringify({ type: 'ping' })));
      await new Promise((r) => setTimeout(r, 30));
      expect(sentMessages(mockWs).some((m) => m.type === 'pong')).toBe(false);

      // 缓冲回落 → 暂缓的发送恢复
      mockWs.bufferedAmount = 0;
      await waitUntil(() => sentMessages(mockWs).some((m) => m.type === 'pong'));
    } finally {
      client.stop();
      await runPromise.catch(() => {});
    }
  });

  it('背压等待期间连接离开 OPEN 状态则放弃发送（关闭路径）', async () => {
    const { client, mockWs, runPromise } = await createConnectedClient();
    try {
      mockWs.bufferedAmount = 4 * 1024 * 1024 + 1;
      mockWs.emit('message', Buffer.from(JSON.stringify({ type: 'ping' })));
      await new Promise((r) => setImmediate(r));

      // 连接关闭：readyState 离开 OPEN（真实 ws 库在 close 事件前置为 CLOSED）
      mockWs.readyState = 3;
      mockWs.emit('close');
      await new Promise((r) => setTimeout(r, 30));

      // 暂缓中的 pong 被放弃，且等待循环退出不悬挂
      expect(sentMessages(mockWs).some((m) => m.type === 'pong')).toBe(false);
    } finally {
      client.stop();
      await runPromise.catch(() => {});
    }
  });

  it('本地 socket 写满（write 返回 false）时等待 drain 再继续', async () => {
    const client = new TunnelClient({
      serverUrl: 'ws://test-server',
      token: 'test-token',
      targetUrl: 'http://localhost:3000',
    });
    const fakeSocket = new EventEmitter();
    let drained = false;
    const pending = (client as any).awaitSocketDrain(fakeSocket).then(() => {
      drained = true;
    });

    await new Promise((r) => setImmediate(r));
    expect(drained).toBe(false); // drain 前 promise 不 settle

    fakeSocket.emit('drain');
    await pending;
    expect(drained).toBe(true);
  });

  it('等待 drain 期间连接关闭/出错时放弃等待，不悬挂', async () => {
    const client = new TunnelClient({
      serverUrl: 'ws://test-server',
      token: 'test-token',
      targetUrl: 'http://localhost:3000',
    });
    const fakeSocket = new EventEmitter();
    let drained = false;
    const pending = (client as any).awaitSocketDrain(fakeSocket).then(() => {
      drained = true;
    });

    await new Promise((r) => setImmediate(r));
    expect(drained).toBe(false);

    fakeSocket.emit('close');
    await pending;
    expect(drained).toBe(true);
  });
});

describe('TunnelClient - keepalive', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('keepalive 超时无 pong 应 terminate 触发重连', async () => {
    const WebSocketMock = vi.mocked((await import('ws')).default);
    let mockWs!: MockWebSocket;
    WebSocketMock.mockImplementationOnce(() => {
      mockWs = new MockWebSocket();
      return mockWs as any;
    }).mockImplementation(() => {
      const ws = new MockWebSocket();
      Promise.resolve().then(() => ws.emit('close'));
      return ws as any;
    });

    const client = new TunnelClient({
      serverUrl: 'ws://test-server',
      token: 'test-token',
      targetUrl: 'http://localhost:3000',
      reconnectInterval: 50,
      keepaliveInterval: 50,
      keepaliveTimeout: 150,
    });
    const runPromise = client.run();
    await new Promise((r) => setImmediate(r));

    mockWs.emit(
      'message',
      Buffer.from(JSON.stringify({ type: 'auth_ok', domain: 'd', tunnel_id: 't' }))
    );
    await new Promise((r) => setImmediate(r));

    // ~50ms 应发出协议 ping
    await new Promise((r) => setTimeout(r, 120));
    const sent = (mockWs.send.mock.calls as string[][]).map((a) => JSON.parse(a[0]));
    expect(sent.some((m) => m.type === 'ping')).toBe(true);

    // 150ms 无 pong → terminate
    await new Promise((r) => setTimeout(r, 200));
    expect(mockWs.terminate).toHaveBeenCalled();

    client.stop();
    await runPromise.catch(() => {});
  }, 5000);
});

// ================================================================
// 协议 v2 binary_frames（T2）：WS 二进制帧数据面
// - auth 声明 ['binary_frames']；
// - 协商启用时双向 tcp_data 走二进制帧（无 base64/JSON）；
// - 未协商收到二进制 → 丢弃 + warning，连接不断（F10 语义）。
// ================================================================

import { decodeTcpDataFrame, encodeTcpDataFrame } from './framing.js';

/** 提取 mockWs 收到的所有二进制 send（Buffer） */
function sentBinaryFrames(mockWs: MockWebSocket): Buffer[] {
  return (mockWs.send.mock.calls as unknown[][])
    .map((args) => args[0])
    .filter((d): d is Buffer => Buffer.isBuffer(d));
}

describe('TunnelClient - binary_frames（协议 v2）', () => {
  // 本 describe 自有的清理链（与上方 TCP 隧道模式的 disposables 互不相干）
  let locals: Array<() => Promise<void> | void>;

  beforeEach(() => {
    locals = [];
  });

  afterEach(async () => {
    for (const dispose of [...locals].reverse()) {
      await dispose();
    }
    vi.clearAllMocks();
  });

  /** 注册回环服务与客户端的清理（逆序执行） */
  function track(server: net.Server, client: TunnelClient, runPromise: Promise<void>): void {
    locals.push(async () => await closeServer(server));
    locals.push(async () => {
      client.stop();
      await runPromise.catch(() => {});
    });
  }

  it('auth 声明 binary_frames 能力', async () => {
    const { client, mockWs, runPromise } = await createConnectedClient();
    try {
      // 'open' 触发 auth 发送（mock 默认不 emit open，显式触发）
      mockWs.emit('open');
      await new Promise((r) => setImmediate(r));
      const authCall = (mockWs.send.mock.calls as string[][]).find(
        (args) => typeof args[0] === 'string' && args[0].includes('"type":"auth"')
      );
      expect(authCall).toBeDefined();
      const auth = JSON.parse(authCall![0]);
      expect(auth.capabilities).toContain('binary_frames');
    } finally {
      client.stop();
      await runPromise.catch(() => {});
    }
  });

  it('未协商（0.7.x 服务端 auth_ok 无 capabilities）：tcp_data 仍走 JSON+base64', async () => {
    const { server, port, connections } = await startTcpServer((data, socket) =>
      socket.write(data)
    );
    const { client, mockWs, runPromise } = await createTcpTestClient(
      `http://127.0.0.1:${port}`
    );
    track(server, client, runPromise);

    const connId = 'conn-json-fallback';
    mockWs.emit(
      'message',
      Buffer.from(JSON.stringify({ type: 'tcp_connect', conn_id: connId }))
    );
    await waitUntil(() => connections.length === 1);

    const payload = Buffer.from('json-fallback-data');
    mockWs.emit(
      'message',
      Buffer.from(
        JSON.stringify({ type: 'tcp_data', conn_id: connId, data: payload.toString('base64') })
      )
    );

    await waitUntil(() => sentOf(mockWs, 'tcp_data', connId).length >= 1);
    // 回声全部是 JSON 文本（无二进制帧）
    expect(sentBinaryFrames(mockWs)).toHaveLength(0);
    const chunks = sentOf(mockWs, 'tcp_data', connId);
    expect(Buffer.from(chunks[0].data, 'base64').equals(payload)).toBe(true);
  });

  it('协商 binary_frames：目标→服务端方向发二进制帧（conn_id+payload 直达）', async () => {
    const { server, port, connections } = await startTcpServer((data, socket) =>
      socket.write(data)
    );
    const { client, mockWs, runPromise } = await createTcpTestClient(
      `http://127.0.0.1:${port}`,
      { capabilities: ['binary_frames'] }
    );
    track(server, client, runPromise);

    const connId = '11111111-2222-4333-8444-555555555555';
    mockWs.emit(
      'message',
      Buffer.from(JSON.stringify({ type: 'tcp_connect', conn_id: connId }))
    );
    await waitUntil(() => connections.length === 1);

    // 回环服务把收到的数据原样返回 → 客户端应以二进制帧发回
    const payload = Buffer.from('你好，二进制帧 \x00\x01\x02');
    mockWs.emit(
      'message',
      Buffer.from(JSON.stringify({ type: 'tcp_data', conn_id: connId, data: payload.toString('base64') }))
    );

    await waitUntil(() => sentBinaryFrames(mockWs).length >= 1);
    const frame = sentBinaryFrames(mockWs)[0];
    const decoded = decodeTcpDataFrame(frame);
    expect(decoded.connId).toBe(connId);
    expect(Buffer.from(decoded.payload).equals(payload)).toBe(true);
    // 二进制模式下不再发 JSON tcp_data
    expect(sentOf(mockWs, 'tcp_data', connId)).toHaveLength(0);
  });

  it('协商 binary_frames：服务端→目标方向收到二进制帧写入本地连接', async () => {
    let received = Buffer.alloc(0);
    const { server, port, connections } = await startTcpServer((data) => {
      received = Buffer.concat([received, data]);
    });
    const { client, mockWs, runPromise } = await createTcpTestClient(
      `http://127.0.0.1:${port}`,
      { capabilities: ['binary_frames'] }
    );
    track(server, client, runPromise);

    const connId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    mockWs.emit(
      'message',
      Buffer.from(JSON.stringify({ type: 'tcp_connect', conn_id: connId }))
    );
    await waitUntil(() => connections.length === 1);

    // 服务端下发二进制帧（isBinary=true）
    const payload = Buffer.from('server->client via binary frame');
    mockWs.emit('message', encodeTcpDataFrame(connId, payload), true);

    await waitUntil(() => received.length >= payload.length);
    expect(received.equals(payload)).toBe(true);
  });

  it('未协商收到二进制消息：丢弃且连接不断（ping/pong 仍工作）', async () => {
    const { client, mockWs, runPromise } = await createConnectedClient();
    try {
      // 未协商连接收到二进制（isBinary=true）→ 丢弃
      mockWs.emit(
        'message',
        encodeTcpDataFrame('99999999-9999-4999-8999-999999999999', Buffer.from('junk')),
        true
      );
      await new Promise((r) => setImmediate(r));

      // 连接仍健康：ping → pong
      mockWs.emit('message', Buffer.from(JSON.stringify({ type: 'ping' })));
      await waitUntil(() => sentMessages(mockWs).some((m) => m.type === 'pong'));
    } finally {
      client.stop();
      await runPromise.catch(() => {});
    }
  });

  it('协商后收到畸形二进制帧：丢弃且连接不断', async () => {
    const { client, mockWs, runPromise } = await createTcpTestClient('http://127.0.0.1:1', {
      capabilities: ['binary_frames'],
    });
    try {
      // 错版本标记的畸形帧
      const bad = encodeTcpDataFrame('88888888-8888-4888-9888-888888888888', Buffer.from('x'));
      bad[0] = 0x7f;
      mockWs.emit('message', bad, true);
      // 过短帧
      mockWs.emit('message', Buffer.from([0x02, 0x01, 0x00]), true);
      await new Promise((r) => setImmediate(r));

      // 连接仍健康：ping → pong
      mockWs.emit('message', Buffer.from(JSON.stringify({ type: 'ping' })));
      await waitUntil(() => sentMessages(mockWs).some((m) => m.type === 'pong'));
    } finally {
      client.stop();
      await runPromise.catch(() => {});
    }
  });

  it('断开重连后协商结果清空：旧连接的能力不带入新连接', async () => {
    const { client, mockWs, runPromise } = await createConnectedClient();
    try {
      // 先用带 capabilities 的 auth_ok 建立协商（模拟新服务端）
      mockWs.emit(
        'message',
        Buffer.from(
          JSON.stringify({
            type: 'auth_ok',
            domain: 'test-domain',
            tunnel_id: 'tid',
            capabilities: ['binary_frames'],
          })
        )
      );
      await new Promise((r) => setImmediate(r));
      expect(((client as any).negotiated as Set<string>).has('binary_frames')).toBe(true);

      // 服务端关闭连接（close handler 应清空 negotiated）
      mockWs.emit('close');
      await new Promise((r) => setImmediate(r));

      expect(((client as any).negotiated as Set<string>).size).toBe(0);
    } finally {
      client.stop();
      await runPromise.catch(() => {});
    }
  });
});
// ================================================================
// 协议 v2 udp（T4）：UDP 会话透传
// - auth 声明 'udp'；未协商收到 udp_open / 0x03 帧 → 丢弃 + warning（不断连）；
// - udp_open → 建到目标（真实 UDP 回环 echo）的 dgram socket；
//   0x03 帧下发 → 写目标；目标回包 → 0x03 帧回服务端；
// - udp_close（服务端发起）→ 本地 socket 关闭；WS 断连 → 全量清理。
// ================================================================

import { decodeUdpDataFrame, encodeUdpDataFrame } from './framing.js';
import * as dgram from 'dgram';
import type { Socket as DgramSocket } from 'dgram';

/** 启动真实 UDP echo 服务（127.0.0.1 随机端口），记录收到的数据报 */
async function startUdpEchoServer(): Promise<{
  port: number;
  received: Buffer[];
  close: () => Promise<void>;
}> {
  const received: Buffer[] = [];
  const server = dgram.createSocket('udp4');
  server.on('message', (data, rinfo) => {
    received.push(Buffer.from(data));
    server.send(data, rinfo.port, rinfo.address);
  });
  await new Promise<void>((resolve) => server.bind(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    received,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

/** sentBinaryFrames 的 UDP 子集：解出全部 0x03 帧 */
function sentUdpFrames(
  mockWs: MockWebSocket
): Array<{ sessionId: string; payload: Buffer<ArrayBufferLike> }> {
  return sentBinaryFrames(mockWs)
    .map((frame): { sessionId: string; payload: Buffer<ArrayBufferLike> } | null => {
      try {
        const { sessionId, payload } = decodeUdpDataFrame(frame);
        return { sessionId, payload: Buffer.from(payload) };
      } catch {
        return null;
      }
    })
    .filter((v): v is { sessionId: string; payload: Buffer<ArrayBufferLike> } => v !== null);
}

/** 提取 mockWs 收到的 udp_close 控制面消息 */
function sentUdpClose(
  mockWs: MockWebSocket
): Array<{ session_id: string; reason?: string | null }> {
  return sentMessages(mockWs)
    .filter((m) => m.type === 'udp_close')
    .map((m) => ({ session_id: m.session_id, reason: m.reason }));
}

describe('TunnelClient - UDP 会话（协议 v2 T4）', () => {
  let locals: Array<() => Promise<void> | void>;

  beforeEach(() => {
    locals = [];
  });

  afterEach(async () => {
    for (const dispose of [...locals].reverse()) {
      await dispose();
    }
    vi.clearAllMocks();
  });

  function track(
    server: { close: () => Promise<void> },
    client: TunnelClient,
    runPromise: Promise<void>
  ): void {
    locals.push(async () => await server.close());
    locals.push(async () => {
      client.stop();
      await runPromise.catch(() => {});
    });
  }

  it('auth 声明 udp 能力', async () => {
    const { client, mockWs, runPromise } = await createConnectedClient();
    try {
      mockWs.emit('open');
      await new Promise((r) => setImmediate(r));
      const authCall = (mockWs.send.mock.calls as string[][]).find(
        (args) => typeof args[0] === 'string' && args[0].includes('"type":"auth"')
      );
      expect(authCall).toBeDefined();
      const auth = JSON.parse(authCall![0]);
      expect(auth.capabilities).toContain('udp');
    } finally {
      client.stop();
      await runPromise.catch(() => {});
    }
  });

  it('udp_open 建真实 socket；0x03 帧下发写目标；目标回包 0x03 帧回服务端（双向打流通）', async () => {
    const echo = await startUdpEchoServer();
    const { client, mockWs, runPromise } = await createTcpTestClient(
      `http://127.0.0.1:${echo.port}`,
      { capabilities: ['binary_frames', 'udp'] }
    );
    track(echo, client, runPromise);

    const sessionId = '3f2a1b4c-5d6e-4f80-9a1b-2c3d4e5f6a7b';
    mockWs.emit(
      'message',
      Buffer.from(JSON.stringify({ type: 'udp_open', session_id: sessionId }))
    );
    await waitUntil(() => ((client as any).udpSessions as Map<string, unknown>).has(sessionId));

    // 服务端 → 客户端帧（isBinary=true）→ 写目标
    const payload = Buffer.from('hello udp \x00\x01\xff');
    mockWs.emit('message', encodeUdpDataFrame(sessionId, payload), true);
    await waitUntil(() => echo.received.length >= 1);
    expect(echo.received[0].equals(payload)).toBe(true);

    // echo 回包 → 客户端 0x03 帧回服务端
    await waitUntil(() => sentUdpFrames(mockWs).length >= 1);
    const out = sentUdpFrames(mockWs)[0];
    expect(out.sessionId).toBe(sessionId);
    expect(out.payload.equals(payload)).toBe(true);
    // 回发是二进制帧，无 JSON udp_data 变体（PROTOCOL_V2 §5：不做 base64 JSON 数据变体）
    expect(sentMessages(mockWs).some((m) => m.type === 'udp_data')).toBe(false);
  });

  it('未协商 udp：udp_open 与 0x03 帧均丢弃，连接不断（ping/pong 仍工作）', async () => {
    const { client, mockWs, runPromise } = await createConnectedClient();
    try {
      const sessionId = '99999999-9999-4999-8999-999999999999';
      mockWs.emit(
        'message',
        Buffer.from(JSON.stringify({ type: 'udp_open', session_id: sessionId }))
      );
      mockWs.emit('message', encodeUdpDataFrame(sessionId, Buffer.from('junk')), true);
      await new Promise((r) => setImmediate(r));

      expect(((client as any).udpSessions as Map<string, unknown>).size).toBe(0);
      expect(sentUdpClose(mockWs)).toHaveLength(0);

      // 连接仍健康：ping → pong
      mockWs.emit('message', Buffer.from(JSON.stringify({ type: 'ping' })));
      await waitUntil(() => sentMessages(mockWs).some((m) => m.type === 'pong'));
    } finally {
      client.stop();
      await runPromise.catch(() => {});
    }
  });

  it('协商后收到畸形 udp 帧 / 未知会话帧：丢弃且连接不断', async () => {
    const { client, mockWs, runPromise } = await createTcpTestClient('http://127.0.0.1:1', {
      capabilities: ['binary_frames', 'udp'],
    });
    try {
      const bad = encodeUdpDataFrame('88888888-8888-4888-9888-888888888888', Buffer.from('x'));
      bad[0] = 0x7f;
      mockWs.emit('message', bad, true);
      // 过短帧 + 未知会话帧
      mockWs.emit('message', Buffer.from([0x02, 0x03, 0x00]), true);
      mockWs.emit(
        'message',
        encodeUdpDataFrame('77777777-7777-4777-8777-777777777777', Buffer.from('orphan')),
        true
      );
      await new Promise((r) => setImmediate(r));

      mockWs.emit('message', Buffer.from(JSON.stringify({ type: 'ping' })));
      await waitUntil(() => sentMessages(mockWs).some((m) => m.type === 'pong'));
    } finally {
      client.stop();
      await runPromise.catch(() => {});
    }
  });

  it('服务端 udp_close（空闲回收）：本地 socket 关闭、会话出表、不回执 udp_close', async () => {
    const echo = await startUdpEchoServer();
    const { client, mockWs, runPromise } = await createTcpTestClient(
      `http://127.0.0.1:${echo.port}`,
      { capabilities: ['binary_frames', 'udp'] }
    );
    track(echo, client, runPromise);

    const sessionId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    mockWs.emit(
      'message',
      Buffer.from(JSON.stringify({ type: 'udp_open', session_id: sessionId }))
    );
    await waitUntil(() => ((client as any).udpSessions as Map<string, unknown>).has(sessionId));

    mockWs.emit(
      'message',
      Buffer.from(
        JSON.stringify({ type: 'udp_close', session_id: sessionId, reason: 'idle timeout' })
      )
    );
    await waitUntil(() => !((client as any).udpSessions as Map<string, unknown>).has(sessionId));

    // 服务端发起的关闭不回执 udp_close（发起方就是服务端）
    await new Promise((r) => setImmediate(r));
    expect(sentUdpClose(mockWs)).toHaveLength(0);
  });

  it('WS 断连：UDP 会话全量清理（socket 关闭、会话表清空）', async () => {
    const echo = await startUdpEchoServer();
    const { client, mockWs, runPromise } = await createTcpTestClient(
      `http://127.0.0.1:${echo.port}`,
      { capabilities: ['binary_frames', 'udp'] }
    );
    track(echo, client, runPromise);

    const sessions = (client as any).udpSessions as Map<string, { socket: DgramSocket }>;
    mockWs.emit(
      'message',
      Buffer.from(
        JSON.stringify({ type: 'udp_open', session_id: 'bbbbbbbb-1111-4111-8111-111111111111' })
      )
    );
    mockWs.emit(
      'message',
      Buffer.from(
        JSON.stringify({ type: 'udp_open', session_id: 'bbbbbbbb-2222-4222-8222-222222222222' })
      )
    );
    await waitUntil(() => sessions.size === 2);

    // WS 断连 → close handler 清理全部会话：两个 socket 都触发 'close' 事件
    const allClosed = new Promise<string>((resolve) => {
      const socks = [...sessions.values()].map((s) => s.socket);
      let n = 0;
      for (const s of socks) {
        s.once('close', () => {
          n++;
          if (n === 2) resolve('all-closed');
        });
      }
    });
    mockWs.emit('close');
    expect(await allClosed).toBe('all-closed');
    expect(sessions.size).toBe(0);
  });

  it('目标 socket 错误（目标不可达）：清理会话并回执 udp_close', async () => {
    // 先占一个 UDP 端口再关闭，制造回环上无监听的不可达目标
    const probe = dgram.createSocket('udp4');
    await new Promise<void>((resolve) => probe.bind(0, '127.0.0.1', resolve));
    const deadPort = (probe.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(resolve));

    const { client, mockWs, runPromise } = await createTcpTestClient(
      `http://127.0.0.1:${deadPort}`,
      { capabilities: ['binary_frames', 'udp'] }
    );
    locals.push(async () => {
      client.stop();
      await runPromise.catch(() => {});
    });

    const sessionId = 'cccccccc-dddd-4eee-8eee-eeeeeeeeeeee';
    mockWs.emit(
      'message',
      Buffer.from(JSON.stringify({ type: 'udp_open', session_id: sessionId }))
    );
    await waitUntil(() => ((client as any).udpSessions as Map<string, unknown>).has(sessionId));

    // 数据报发往无监听端口 → ICMP 不可达 → socket 'error' → 会话收尾
    mockWs.emit('message', encodeUdpDataFrame(sessionId, Buffer.from('ping')), true);
    await waitUntil(() => sentUdpClose(mockWs).length >= 1, 4000);
    expect(sentUdpClose(mockWs)[0].session_id).toBe(sessionId);
    expect(((client as any).udpSessions as Map<string, unknown>).size).toBe(0);
  });

  it('重复 udp_open 被忽略（不建第二个 socket、不回执）', async () => {
    const echo = await startUdpEchoServer();
    const { client, mockWs, runPromise } = await createTcpTestClient(
      `http://127.0.0.1:${echo.port}`,
      { capabilities: ['binary_frames', 'udp'] }
    );
    track(echo, client, runPromise);

    const sessionId = 'dddddddd-1111-4111-8111-111111111111';
    mockWs.emit(
      'message',
      Buffer.from(JSON.stringify({ type: 'udp_open', session_id: sessionId }))
    );
    await waitUntil(() => ((client as any).udpSessions as Map<string, unknown>).has(sessionId));
    mockWs.emit(
      'message',
      Buffer.from(JSON.stringify({ type: 'udp_open', session_id: sessionId }))
    );
    await new Promise((r) => setImmediate(r));

    expect(((client as any).udpSessions as Map<string, unknown>).size).toBe(1);
    expect(sentUdpClose(mockWs)).toHaveLength(0);
  });
});
// ================================================================
// 协议 v2 chunked_http（T3）：非 SSE 大响应流式回传
// - 门控三条件：request.stream_ok + 协商 chunked_http + 阈值 > 0；
// - Content-Length 已知超阈值直接流式；未知长度越过阈值就地切换；
// - 文本 plain / 二进制 base64；阈值内照旧回 TunnelResponse。
// 本地目标侧用 Node http 起真实回环服务（fetch 直连）。
// ================================================================

import * as http from 'http';

/** 启动临时 HTTP 服务（127.0.0.1 随机端口） */
async function startHttpServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** 下发一条 request 消息给客户端 */
function emitRequest(
  mockWs: MockWebSocket,
  request: Record<string, unknown>
): void {
  mockWs.emit(
    'message',
    Buffer.from(JSON.stringify({ type: 'request', method: 'GET', path: '/', headers: {}, ...request }))
  );
}

describe('TunnelClient - chunked_http（协议 v2 T3）', () => {
  let locals: Array<() => Promise<void> | void>;

  beforeEach(() => {
    locals = [];
  });

  afterEach(async () => {
    for (const dispose of [...locals].reverse()) {
      await dispose();
    }
    vi.clearAllMocks();
  });

  async function setup(
    targetUrl: string,
    authOkExtras: Record<string, unknown>,
    configExtras: Record<string, unknown>
  ) {
    const { client, mockWs, runPromise } = await createTcpTestClient(
      targetUrl,
      authOkExtras,
      configExtras
    );
    locals.push(async () => {
      client.stop();
      await runPromise.catch(() => {});
    });
    return { client, mockWs };
  }

  it('门控：已协商 + stream_ok + 已知长度超阈值 → 发 StreamStart/Chunk/End 序列（plain）', async () => {
    const big = 'y'.repeat(100);
    const { url, close } = await startHttpServer((req, res) => {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(big),
      });
      res.end(big);
    });
    locals.push(close);

    const { mockWs } = await setup(url, { capabilities: ['chunked_http'] }, { streamThresholdBytes: 16 });
    emitRequest(mockWs, { id: 'req-ch-1', stream_ok: true });

    await waitUntil(() => sentOf(mockWs, 'stream_end').length >= 1);
    const starts = sentOf(mockWs, 'stream_start');
    const chunks = sentOf(mockWs, 'stream_chunk');
    const ends = sentOf(mockWs, 'stream_end');
    expect(starts).toHaveLength(1);
    expect(chunks).toHaveLength(1);
    expect(ends).toHaveLength(1);
    expect(starts[0].status).toBe(200);
    expect(starts[0].id).toBe('req-ch-1');
    expect(chunks[0].data).toBe(big);
    expect(chunks[0].encoding).toBe('plain');
    expect(chunks[0].sequence).toBe(0);
    expect(ends[0].total_chunks).toBe(1);
    // 流式路径不再回 response
    expect(sentOfId(mockWs, 'response', 'req-ch-1')).toHaveLength(0);
  });

  it('门控：未协商 chunked_http → 照旧回 response（不发流式）', async () => {
    const big = 'y'.repeat(100);
    const { url, close } = await startHttpServer((req, res) => {
      res.writeHead(200, { 'Content-Length': Buffer.byteLength(big) });
      res.end(big);
    });
    locals.push(close);

    // auth_ok 不带 capabilities（0.7.x 服务端形状）
    const { mockWs } = await setup(url, {}, { streamThresholdBytes: 16 });
    emitRequest(mockWs, { id: 'req-ch-2', stream_ok: true });

    await waitUntil(() => sentOfId(mockWs, 'response', 'req-ch-2').length >= 1);
    expect(sentOfId(mockWs, 'response', 'req-ch-2')[0].body).toBe(big);
    expect(sentOf(mockWs, 'stream_start')).toHaveLength(0);
  });

  it('门控：stream_ok 缺省 → 照旧回 response（缓冲 API 永不收流）', async () => {
    const big = 'y'.repeat(100);
    const { url, close } = await startHttpServer((req, res) => {
      res.writeHead(200, { 'Content-Length': Buffer.byteLength(big) });
      res.end(big);
    });
    locals.push(close);

    const { mockWs } = await setup(url, { capabilities: ['chunked_http'] }, { streamThresholdBytes: 16 });
    emitRequest(mockWs, { id: 'req-ch-3' }); // 无 stream_ok

    await waitUntil(() => sentOfId(mockWs, 'response', 'req-ch-3').length >= 1);
    expect(sentOfId(mockWs, 'response', 'req-ch-3')[0].body).toBe(big);
    expect(sentOf(mockWs, 'stream_start')).toHaveLength(0);
  });

  it('门控：阈值 0 = 从不流式', async () => {
    const big = 'y'.repeat(100);
    const { url, close } = await startHttpServer((req, res) => {
      res.writeHead(200, { 'Content-Length': Buffer.byteLength(big) });
      res.end(big);
    });
    locals.push(close);

    const { mockWs } = await setup(url, { capabilities: ['chunked_http'] }, { streamThresholdBytes: 0 });
    emitRequest(mockWs, { id: 'req-ch-4', stream_ok: true });

    await waitUntil(() => sentOfId(mockWs, 'response', 'req-ch-4').length >= 1);
    expect(sentOf(mockWs, 'stream_start')).toHaveLength(0);
  });

  it('门控：已知长度未超阈值 → 照旧回 response', async () => {
    const { url, close } = await startHttpServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': 5 });
      res.end('small');
    });
    locals.push(close);

    const { mockWs } = await setup(url, { capabilities: ['chunked_http'] }, { streamThresholdBytes: 16 });
    emitRequest(mockWs, { id: 'req-ch-5', stream_ok: true });

    await waitUntil(() => sentOfId(mockWs, 'response', 'req-ch-5').length >= 1);
    expect(sentOfId(mockWs, 'response', 'req-ch-5')[0].body).toBe('small');
    expect(sentOf(mockWs, 'stream_start')).toHaveLength(0);
  });

  it('二进制 content-type → encoding=base64，可解码回原始字节', async () => {
    const payload = Buffer.from([0, 1, 2, 250, 251, 252, 253, 254, 255, 9, 8, 7, 6, 5, 4, 3, 2, 1]);
    const { url, close } = await startHttpServer((req, res) => {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': payload.length,
      });
      res.end(payload);
    });
    locals.push(close);

    const { mockWs } = await setup(url, { capabilities: ['chunked_http'] }, { streamThresholdBytes: 16 });
    emitRequest(mockWs, { id: 'req-ch-6', stream_ok: true });

    await waitUntil(() => sentOf(mockWs, 'stream_end').length >= 1);
    const chunk = sentOf(mockWs, 'stream_chunk')[0];
    expect(chunk.encoding).toBe('base64');
    expect(Buffer.from(chunk.data, 'base64').equals(payload)).toBe(true);
    expect(sentOf(mockWs, 'stream_chunk')[0].sequence).toBe(0);
  });

  it('Content-Length 未知：越过阈值就地切换，已缓冲字节作首批数据块', async () => {
    const part1 = 'a'.repeat(10);
    const part2 = 'b'.repeat(10); // 累计 20 > 阈值 16
    const { url, close } = await startHttpServer((req, res) => {
      // 不带 Content-Length → Node 走 chunked transfer-encoding（长度未知）
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.write(part1);
      res.write(part2);
      res.end();
    });
    locals.push(close);

    const { mockWs } = await setup(url, { capabilities: ['chunked_http'] }, { streamThresholdBytes: 16 });
    emitRequest(mockWs, { id: 'req-ch-7', stream_ok: true });

    await waitUntil(() => sentOf(mockWs, 'stream_end').length >= 1);
    const chunks = sentOf(mockWs, 'stream_chunk');
    expect(chunks).toHaveLength(1);
    expect(chunks[0].data).toBe(part1 + part2);
    expect(chunks[0].encoding).toBe('plain');
    expect(sentOf(mockWs, 'stream_end')[0].total_chunks).toBe(1);
    expect(sentOfId(mockWs, 'response', 'req-ch-7')).toHaveLength(0);
  });
});

describe('TunnelClient - 认证被拒不自动升级 force（互踢防护回归 2026-09-30）', () => {
  afterEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  it('曾连接过、被 auth_error 拒绝后，重连认证也不得携带 force', async () => {
    const WebSocketMock = vi.mocked((await import('ws')).default);
    WebSocketMock.mockReset();
    const instances: MockWebSocket[] = [];
    WebSocketMock.mockImplementation(() => {
      const ws = new MockWebSocket();
      instances.push(ws);
      return ws as any;
    });

    const client = new TunnelClient({
      serverUrl: 'ws://test-server',
      token: 'test-token',
      targetUrl: 'http://localhost:3000',
      reconnectInterval: 10,
    });
    const runPromise = client.run();
    await new Promise((r) => setImmediate(r));

    // 1) 首次连接成功
    expect(instances[0]).toBeTruthy();
    instances[0].emit('open');
    instances[0].emit(
      'message',
      Buffer.from(JSON.stringify({ type: 'auth_ok', domain: 'dsh' }))
    );
    await waitUntil(() => instances[0].send.mock.calls.some(([d]) => String(d).includes('"auth"')));

    // 2) 服务端断开 → 客户端自动重连
    instances[0].emit('close');
    await waitUntil(() => instances.length >= 2);

    // 3) 第二次连接被拒（已被另一客户端占用）
    instances[1].emit('open');
    instances[1].emit(
      'message',
      Buffer.from(
        JSON.stringify({
          type: 'auth_error',
          error: '已有活跃连接存在，使用 --force 参数可强制抢占',
          code: 'auth_failed',
        })
      )
    );

    // 4) 第三次连接的认证帧必须 force=false——被拒不升级强抢，
    //    否则两个客户端互相 force 抢占形成互踢死循环（09-30 /dsh/ 失联事故）
    await waitUntil(() => instances.length >= 3);
    instances[2].emit('open');
    const thirdAuth = instances[2].send.mock.calls.find(([d]) =>
      String(d).includes('"auth"')
    );
    expect(thirdAuth).toBeTruthy();
    expect(JSON.parse(String(thirdAuth![0])).force).toBe(false);

    client.stop();
    await runPromise.catch(() => {});
  });
});

// ================================================================
// 出站代理（客户端 → server 的 WS 经 HTTP CONNECT 代理）
// - 配置 proxy 时：构造期校验（SOCKS fail fast）、WebSocket 第二参数带 agent；
// - 未配置 proxy 时：选项保持 { perMessageDeflate: true }（既有行为不变）。
// ================================================================

import { HttpsProxyAgent } from 'https-proxy-agent';

describe('TunnelClient - 出站代理（CONNECT）', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('配置 proxy：WebSocket 选项带 HttpsProxyAgent 实例', async () => {
    const WebSocketMock = vi.mocked((await import('ws')).default);
    let mockWs!: MockWebSocket;
    WebSocketMock.mockImplementationOnce(() => {
      mockWs = new MockWebSocket();
      return mockWs as any;
    }).mockImplementation(() => {
      const ws = new MockWebSocket();
      Promise.resolve().then(() => ws.emit('close'));
      return ws as any;
    });

    const client = new TunnelClient({
      serverUrl: 'ws://test-server',
      token: 'test-token',
      targetUrl: 'http://localhost:3000',
      reconnectInterval: 100,
      proxy: 'http://127.0.0.1:7890',
    });
    const runPromise = client.run();
    await new Promise((r) => setImmediate(r));
    client.stop();
    await runPromise.catch(() => {});

    const [url, options] = (WebSocketMock.mock.calls as unknown[][])[0] as [
      string,
      Record<string, unknown>,
    ];
    expect(url).toBe('ws://test-server');
    expect(options.perMessageDeflate).toBe(true);
    expect(options.agent).toBeInstanceOf(HttpsProxyAgent);
  });

  it('proxy 值归一化存储（validateProxy 去空白），直连为空串', () => {
    const proxied = new TunnelClient({
      serverUrl: 'ws://s',
      token: 't',
      targetUrl: 'http://localhost:3000',
      proxy: '  http://127.0.0.1:7890  ',
    });
    expect((proxied as any).config.proxy).toBe('http://127.0.0.1:7890');

    const direct = new TunnelClient({
      serverUrl: 'ws://s',
      token: 't',
      targetUrl: 'http://localhost:3000',
    });
    expect((direct as any).config.proxy).toBe('');
  });

  it('SOCKS 代理构造期即抛错（fail fast，不进重连循环）', () => {
    expect(
      () =>
        new TunnelClient({
          serverUrl: 'ws://s',
          token: 't',
          targetUrl: 'http://localhost:3000',
          proxy: 'socks5://127.0.0.1:1080',
        })
    ).toThrow(/SOCKS/);
  });
});
