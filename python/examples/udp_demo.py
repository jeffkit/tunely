#!/usr/bin/env python
"""
UDP 隧道演示

一键启动所有服务并演示 UDP 数据报经隧道透传的完整链路：
1. 启动本地 UDP echo 目标服务
2. 启动隧道服务端（含 UDP 监听端口）
3. 启动隧道客户端（声明 udp 能力）
4. 外部 UDP 数据报 → 隧道 → 目标服务 → 原路返回

UDP 是协议 v2 的一等能力（服务端 SERVER_CAPABILITIES = ["binary_frames", "udp"]）。
服务端为 udp_listen 端口开 UDP 监听：外部首包触发 udp_open（JSON 控制面）+
0x03 二进制帧（数据面）；客户端按 session_id 建到目标的 UDP socket 透传。
"""

import asyncio
import socket
import subprocess
import sys
import time
from pathlib import Path


async def wait_for_service(url: str, name: str, timeout: int = 30) -> bool:
    """等待 HTTP 服务启动"""
    import httpx

    print(f"⏳ 等待 {name} 启动...")
    start = time.time()
    async with httpx.AsyncClient() as client:
        while time.time() - start < timeout:
            try:
                response = await client.get(url, timeout=2)
                if response.status_code < 500:
                    print(f"✅ {name} 已就绪")
                    return True
            except Exception:
                pass
            await asyncio.sleep(0.5)
    print(f"❌ {name} 启动超时")
    return False


async def echo_target() -> None:
    """本地 UDP echo 目标服务：收到数据报原样回发（内网 UDP 服务的替身）"""
    class _EchoProtocol(asyncio.DatagramProtocol):
        def datagram_received(self, data: bytes, addr) -> None:
            print(f"  [目标服务] 收到 {len(data)} 字节，回显给 {addr}")
            transport.sendto(data, addr)

    loop = asyncio.get_event_loop()
    transport, _ = await loop.create_datagram_endpoint(
        _EchoProtocol, local_addr=("127.0.0.1", 8091)
    )
    print("✅ UDP echo 目标服务已启动: 127.0.0.1:8091")
    try:
        await asyncio.Future()  # 永久运行
    finally:
        transport.close()


def wait_for_udp_listener(port: int, timeout: int = 10) -> bool:
    """探测服务端 UDP 监听是否就绪（发探测包，无隧道连接时会被静默丢弃——不报错即算就绪）"""
    start = time.time()
    probe = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    probe.settimeout(0.5)
    try:
        while time.time() - start < timeout:
            try:
                probe.sendto(b"probe", ("127.0.0.1", port))
            except OSError:
                time.sleep(0.2)
                continue
            return True
    finally:
        probe.close()
    return False


async def demo_udp_roundtrip() -> None:
    """演示外部 UDP 数据报经隧道往返"""
    print()
    print("=" * 50)
    print("📡 演示: UDP 数据报经隧道往返")
    print("=" * 50)

    ext = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    ext.settimeout(5)
    loop = asyncio.get_running_loop()
    try:
        for i in range(1, 4):
            payload = f"udp-packet-{i}".encode()
            print(f"外部发送: {payload!r} → 127.0.0.1:8095 (服务端 UDP 监听)")
            ext.sendto(payload, ("127.0.0.1", 8095))

            # recvfrom 是阻塞调用，放线程池执行——echo 目标跑在本进程事件循环上，
            # 阻塞主循环会让它收不到隧道客户端回转的数据报
            data, addr = await loop.run_in_executor(None, ext.recvfrom, 65536)
            print(f"外部收到: {data!r} ← {addr}")
            assert data == payload, "echo 目标应原样回发"
            assert addr == ("127.0.0.1", 8095), "回包应来自服务端 UDP 监听端口"
            await asyncio.sleep(0.2)

        print()
        print("✅ UDP 隧道往返成功（首个包触发 udp_open 建会话，后续包复用同一会话）")
    finally:
        ext.close()


async def main():
    """主函数"""
    print()
    print("🎯 tunely UDP 隧道演示")
    print("=" * 50)
    print()

    processes = []
    script_dir = Path(__file__).parent

    print("启动服务...")
    print()

    # 启动 UDP echo 目标服务（本进程内协程，占 8091）
    target_task = asyncio.create_task(echo_target())

    # 启动隧道服务端（udp_demo_server.py，含 UDP 监听 8095 → udp-demo 隧道）
    server_proc = subprocess.Popen(
        [sys.executable, str(script_dir / "udp_demo_server.py")],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    processes.append(server_proc)

    # 等待服务端 HTTP 管理面就绪
    if not await wait_for_service("http://localhost:8085/", "隧道服务端"):
        print("❌ 服务启动失败")
        target_task.cancel()
        for p in processes:
            p.terminate()
        return

    # 等待服务端 UDP 监听就绪
    if not wait_for_udp_listener(8095):
        print("❌ 服务端 UDP 监听启动失败")
        target_task.cancel()
        for p in processes:
            p.terminate()
        return

    # 创建 UDP 模式演示隧道，取 token（demo 服务端固定 admin_api_key=demo-key）
    import httpx

    headers = {"x-api-key": "demo-key"}
    token = None
    async with httpx.AsyncClient() as client:
        response = await client.post(
            "http://localhost:8085/api/tunnels",
            json={"domain": "udp-demo", "name": "UDP 演示隧道"},
            headers=headers,
        )
        if response.status_code in (200, 201):
            token = response.json()["token"]
            print(f"✅ 创建 UDP 演示隧道，token: {token}")
        elif response.status_code == 409:
            # 隧道已存在（上次运行残留）：删除后重建，token 在创建响应中明文返回
            delete = await client.delete(
                "http://localhost:8085/api/tunnels/udp-demo", headers=headers
            )
            if delete.status_code != 200:
                print(f"❌ 删除已存在的隧道失败: {delete.text}")
            else:
                response = await client.post(
                    "http://localhost:8085/api/tunnels",
                    json={"domain": "udp-demo", "name": "UDP 演示隧道"},
                    headers=headers,
                )
                if response.status_code in (200, 201):
                    token = response.json()["token"]
                    print(f"✅ 重建 UDP 演示隧道，token: {token}")
                else:
                    print(f"❌ 重建隧道失败: {response.text}")
        else:
            print(f"❌ 创建隧道失败: {response.text}")

    if not token:
        target_task.cancel()
        for p in processes:
            p.terminate()
        return

    # 启动隧道客户端（target=http://127.0.0.1:8091，即 echo 目标服务）
    client_proc = subprocess.Popen(
        [sys.executable, str(script_dir / "udp_demo_client.py"), "--token", token],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    processes.append(client_proc)

    # 等待隧道客户端连接
    print("⏳ 等待隧道客户端连接...")
    connected = False
    async with httpx.AsyncClient() as client:
        for _ in range(20):
            await asyncio.sleep(0.5)
            try:
                response = await client.get(
                    "http://localhost:8085/api/tunnels", headers=headers
                )
                tunnels = response.json()
                demo_tunnel = next(
                    (t for t in tunnels if t["domain"] == "udp-demo"), None
                )
                if demo_tunnel and demo_tunnel.get("connected"):
                    connected = True
                    break
            except Exception:
                pass
    if not connected:
        print("❌ 隧道客户端连接失败")
        target_task.cancel()
        for p in processes:
            p.terminate()
        return
    print("✅ 隧道客户端已连接（声明 udp 能力）")

    try:
        # 演示 UDP 数据报经隧道往返
        await demo_udp_roundtrip()

        print()
        print("=" * 50)
        print("🎉 演示完成！")
        print("=" * 50)
        print()
        print("你可以继续测试:")
        print()
        print("  # 发送任意 UDP 包（会话空闲 60s 后由服务端回收）")
        print("  echo -n hello | nc -u -w1 127.0.0.1 8095")
        print()
    finally:
        target_task.cancel()
        if processes:
            print("停止服务...")
            for p in processes:
                p.terminate()
            print("✅ 服务已停止")


if __name__ == "__main__":
    asyncio.run(main())
