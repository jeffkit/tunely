#!/usr/bin/env python
"""
UDP 演示隧道客户端

连接到 UDP 演示服务端（udp_demo_server.py），把 UDP 会话透传到本地目标服务。
与示例 client.py 的唯一区别：target 指向 UDP echo 目标服务（127.0.0.1:8091）。

客户端在认证时声明 udp 能力；服务端发来 udp_open（JSON）后按 session_id
建立到目标的 UDP socket，之后 0x03 二进制帧双向透传——客户端代码无需
自行处理帧编解码（UdpSession 已封装）。
"""

import asyncio
import logging

from tunely import TunnelClient
from tunely.config import TunnelClientConfig

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s - %(name)s - %(levelname)s - %(message)s",
)
logger = logging.getLogger(__name__)


async def run_client(token: str, target_url: str = "http://127.0.0.1:8091") -> None:
    """运行隧道客户端"""
    config = TunnelClientConfig(
        server_url="ws://localhost:8085/ws/tunnel",
        token=token,
        target_url=target_url,
        reconnect_interval=5.0,
    )

    client = TunnelClient(config=config)

    def on_connect():
        logger.info(f"✅ 已连接到隧道服务端，域名: {client.domain}（已声明 udp 能力）")

    def on_disconnect():
        logger.info("⚠️ 连接断开")

    client.on_connect(on_connect)
    client.on_disconnect(on_disconnect)

    print("=" * 50)
    print("🔗 UDP 隧道客户端启动")
    print("=" * 50)
    print(f"服务端: {config.server_url}")
    print(f"目标服务: {config.target_url}")
    print("=" * 50)

    try:
        await client.run()
    except KeyboardInterrupt:
        logger.info("客户端停止")
        await client.stop()


async def main():
    """主函数"""
    import argparse

    parser = argparse.ArgumentParser(description="tunely UDP 隧道客户端示例")
    parser.add_argument("--token", "-t", required=True, help="隧道 token")
    parser.add_argument(
        "--target", "-T", default="http://127.0.0.1:8091", help="目标服务 URL"
    )
    args = parser.parse_args()

    await run_client(args.token, args.target)


if __name__ == "__main__":
    asyncio.run(main())
