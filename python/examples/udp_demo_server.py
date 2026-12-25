#!/usr/bin/env python
"""
UDP 演示隧道服务端

在示例 server.py 的基础上增加 UDP 监听端口（8095 → udp-demo 隧道）。
UDP 监听由 TunnelServerConfig.udp_listen 配置，格式与 TCP 监听相同：
'port:domain[,port:domain...]'，每端口固定绑定一条隧道。

服务端为该端口开真实 UDP socket：外部首包触发 udp_open + 0x03 二进制帧
经 WebSocket 发往隧道客户端；目标回包按会话路由回原外部地址。
"""

import logging

import uvicorn
from fastapi import FastAPI

from tunely import TunnelServer, TunnelServerConfig

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)

# 创建 FastAPI 应用
app = FastAPI(title="Tunnel Server - UDP 演示")

# 创建隧道服务器：udp_listen 开启 UDP 监听（8095 端口 → udp-demo 隧道）；
# 会话空闲 60 秒（默认）后由 sweeper 回收（udp_close + 删映射）
tunnel_server = TunnelServer(
    config=TunnelServerConfig(
        database_url="sqlite+aiosqlite:///./udp_tunnels.db",
        ws_path="/ws/tunnel",
        admin_api_key="demo-key",
        udp_listen="8095:udp-demo",
    )
)

# 注册隧道服务路由
app.include_router(tunnel_server.router)


@app.on_event("startup")
async def startup():
    """应用启动时初始化隧道服务器"""
    await tunnel_server.initialize()
    logger.info("隧道服务器已初始化（UDP 监听: 127.0.0.1:8095 → udp-demo）")


@app.get("/")
async def root():
    """根路径"""
    return {
        "service": "Tunnel Server (UDP demo)",
        "endpoints": {
            "websocket": "/ws/tunnel",
            "create_tunnel": "POST /api/tunnels",
            "list_tunnels": "GET /api/tunnels",
            "udp_listen": "127.0.0.1:8095 → udp-demo 隧道",
        },
    }


if __name__ == "__main__":
    print("=" * 50)
    print("🚀 UDP 演示隧道服务端启动")
    print("=" * 50)
    print("HTTP 管理面: http://localhost:8085")
    print("WebSocket 端点: ws://localhost:8085/ws/tunnel")
    print("UDP 监听: 127.0.0.1:8095 → udp-demo 隧道")
    print("=" * 50)
    uvicorn.run(app, host="0.0.0.0", port=8085)
