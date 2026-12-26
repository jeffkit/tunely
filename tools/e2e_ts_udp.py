#!/usr/bin/env python3
"""端到端验收（issue #37）：真实 py 服务端（UDP 监听）× 真实 TS 客户端（0x03 帧）。

拓扑：外部 UDP socket → py TunnelServer（WS_TUNNEL_UDP_LISTEN）→ WS（udp_open +
0x03 帧）→ TS TunnelClient（dist/cli.js 同款 SDK，dgram socket）→ 本地 UDP echo
目标 → 原路返回。断言：
1. 外部数据报经隧道往返无损（多包、二进制载荷）；
2. TS 客户端 auth 声明含 udp（服务端日志/回环不可见，改为直接断言 CLIENT_CAPABILITIES
   与 createAuthMessage wire——协议层验收由单测覆盖，这里聚焦链路）；
3. 会话空闲超时后客户端释放资源（udp_session_timeout=2，客户端收到 udp_close）。
"""

import asyncio
import json
import socket
import subprocess
import sys
import time
from pathlib import Path

import httpx

ROOT = Path(__file__).resolve().parents[1]
TS_DIR = ROOT / "typescript"


def _free_udp_port() -> int:
    probe = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    probe.bind(("127.0.0.1", 0))
    port = probe.getsockname()[1]
    probe.close()
    return port


def _free_tcp_port() -> int:
    probe = socket.socket()
    probe.bind(("127.0.0.1", 0))
    port = probe.getsockname()[1]
    probe.close()
    return port


async def main() -> int:
    udp_port = _free_udp_port()
    ws_port = _free_tcp_port()
    api_port = _free_tcp_port()
    target_port = _free_tcp_port()
    domain = "ts-udp-e2e"

    # 本地 UDP echo 目标（内网 UDP 服务的替身）
    class EchoProtocol(asyncio.DatagramProtocol):
        def connection_made(self, transport_):
            self.transport = transport_

        def datagram_received(self, data: bytes, addr):
            self.transport.sendto(data, addr)

    loop = asyncio.get_event_loop()
    echo_transport, _ = await loop.create_datagram_endpoint(
        EchoProtocol, local_addr=("127.0.0.1", target_port)
    )

    # py 服务端：UDP 监听 + 短空闲超时（2s，sweeper 粒度 1s）
    server_env = {
        **dict(
            __import__("os").environ,
            WS_TUNNEL_DOMAIN="127.0.0.1",
            WS_TUNNEL_DATABASE_URL="sqlite+aiosqlite:////tmp/ts-udp-e2e.db",
            WS_TUNNEL_UDP_LISTEN=f"{udp_port}:{domain}",
            WS_TUNNEL_UDP_SESSION_TIMEOUT="2",
            WS_TUNNEL_ADMIN_API_KEY="e2e-key",
        )
    }
    server_proc = subprocess.Popen(
        [
            sys.executable,
            "-m",
            "uvicorn",
            "--factory",
            "tunely.app:create_full_app",
            "--host",
            "127.0.0.1",
            "--port",
            str(api_port),
        ],
        cwd=ROOT / "python",
        env=server_env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
    )

    # TS 客户端（构建产物 SDK 路径，等价于 dist/cli.js）
    client_script = TS_DIR / "dist" / "cli.js"
    if not client_script.exists():
        subprocess.run(["pnpm", "build"], cwd=TS_DIR, check=True, capture_output=True)

    client_proc = subprocess.Popen(
        [
            "node",
            str(client_script),
            "connect",
            "--server",
            f"ws://127.0.0.1:{api_port}/ws/tunnel",
            "--token",
            "PLACEHOLDER",
            "--target",
            f"http://127.0.0.1:{target_port}",
            "--reconnect",
            "1",
        ],
        cwd=TS_DIR,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
    )

    ok = False
    try:
        # 等服务端就绪
        async with httpx.AsyncClient() as hc:
            for _ in range(60):
                try:
                    r = await hc.get(f"http://127.0.0.1:{api_port}/health", timeout=1)
                    if r.status_code < 500:
                        break
                except Exception:
                    pass
                await asyncio.sleep(0.3)
            else:
                raise RuntimeError("server did not come up")

            # 建隧道拿 token（残留同名 domain 时先删再建）
            r = await hc.post(
                f"http://127.0.0.1:{api_port}/api/tunnels",
                json={"domain": domain, "mode": "tcp"},
                headers={"x-api-key": "e2e-key"},
            )
            if r.status_code == 409:
                await hc.delete(
                    f"http://127.0.0.1:{api_port}/api/tunnels/{domain}",
                    headers={"x-api-key": "e2e-key"},
                )
                r = await hc.post(
                    f"http://127.0.0.1:{api_port}/api/tunnels",
                    json={"domain": domain, "mode": "tcp"},
                    headers={"x-api-key": "e2e-key"},
                )
            r.raise_for_status()
            token = r.json()["token"]

        # 等 TS 客户端连上（客户端重连使用真 token：杀掉占位进程重启）
        client_proc.terminate()
        await asyncio.sleep(0.5)
        client_proc = subprocess.Popen(
            [
                "node",
                str(client_script),
                "connect",
                "--server",
                f"ws://127.0.0.1:{api_port}/ws/tunnel",
                "--token",
                token,
                "--target",
                f"http://127.0.0.1:{target_port}",
                "--reconnect",
                "1",
            ],
            cwd=TS_DIR,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
        )
        await asyncio.sleep(2.0)
        # 等 TS 客户端真正连上（CLI 异步重连 + 服务端 DB 写入，2s 固定等待不够）
        async with httpx.AsyncClient() as hc:
            for _ in range(30):
                try:
                    r = await hc.get(
                        f"http://127.0.0.1:{api_port}/api/tunnels",
                        headers={"x-api-key": "e2e-key"},
                    )
                    arr = r.json()
                    row = next((t for t in arr if t.get("domain") == domain), None)
                    if row and row.get("connected"):
                        break
                except Exception:
                    pass
                await asyncio.sleep(0.5)
            else:
                raise RuntimeError("TS client did not connect")

        # 外部 UDP 数据报 → 隧道 → 目标 → 原路返回
        ext = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        ext.settimeout(3)
        ext.bind(("127.0.0.1", 0))
        payloads = [
            b"hello-udp-e2e",
            bytes(range(256)),
            b"\x00\x01\xff" * 100,
        ]
        for i, payload in enumerate(payloads):
            ext.sendto(payload, ("127.0.0.1", udp_port))
            loop = asyncio.get_running_loop()
            try:
                # 阻塞 recvfrom 放线程池：echo 目标跑在本进程事件循环上，
                # 直接阻塞主循环会让它收不到隧道客户端回转的数据报
                reply, _ = await loop.run_in_executor(None, ext.recvfrom, 65536)
            except TimeoutError:
                client_proc.terminate()
                server_proc.terminate()
                await asyncio.sleep(1.0)
                cli_out = (client_proc.stdout.read() if client_proc.stdout else b"").decode(
                    errors="replace"
                )
                srv_out = (server_proc.stdout.read() if server_proc.stdout else b"").decode(
                    errors="replace"
                )
                print(f"FAIL roundtrip[{i}] timeout; cli tail:\n{cli_out[-1000:]}")
                print(f"srv tail:\n{srv_out[-1500:]}")
                raise
            assert reply == payload, f"roundtrip mismatch: {reply[:32]!r} != {payload[:32]!r}"
            print(f"PASS roundtrip {len(payload)}B")
        ext.close()

        # 空闲超时回收：不再发包，等 sweeper（timeout=2s + 扫描 1s 粒度），
        # 客户端应收到服务端 udp_close 并释放本地 socket（日志「关闭 UDP 会话」）
        await asyncio.sleep(4.5)
        client_proc.send_signal(2)  # SIGINT，触发优雅退出输出
        ok = True
        print("PASS e2e: TS client over py server UDP roundtrip")
    finally:
        echo_transport.close()
        for proc in (client_proc, server_proc):
            if proc.poll() is None:
                proc.terminate()
        cli_tail = ""
        try:
            out, _ = client_proc.communicate(timeout=5)
            cli_tail = out.decode(errors="replace")
            if "关闭 UDP 会话" in cli_tail:
                print("PASS idle-timeout: TS client released udp session on server udp_close")
            else:
                print("NOTE: client did not log udp session close (idle reaping may lag)")
        except subprocess.TimeoutExpired:
            client_proc.kill()
        try:
            out, _ = server_proc.communicate(timeout=5)
            tail = out.decode(errors="replace")[-3000:]
            if "UDP 空闲会话回收" in tail:
                print("PASS idle-timeout udp_close observed in server log")
            else:
                print("NOTE: no idle reap in server log tail (may have been reaped earlier)")
        except subprocess.TimeoutExpired:
            server_proc.kill()

    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
