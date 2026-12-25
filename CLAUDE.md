# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Overview

Tunely is a WebSocket tunnel framework that provides transparent reverse proxy functionality, allowing external access to internal network services through WebSocket connections. The project consists of:

- **Python SDK** (`python/`): Server SDK (embeddable in FastAPI) and client SDK with CLI
- **TypeScript SDK** (`typescript/`): Standalone client SDK and CLI
- **Admin Console** (`admin-console/`): React-based web UI for tunnel management

## Key Architecture

### Communication Protocol

The protocol is defined in both `python/tunely/protocol.py` and `typescript/src/protocol.ts`. These files must stay in sync. The protocol supports:

- **Authentication**: Token-based auth with domain registration
- **Request-Response**: Standard HTTP forwarding through WebSocket messages
- **SSE Streaming**: Server-Sent Events support (v1.1 protocol) with `stream_start`, `stream_chunk`, `stream_end` messages
- **Heartbeat**: Ping/pong keepalive mechanism

### Python Implementation Structure

```
python/tunely/
├── protocol.py          # Message definitions (Pydantic models)
├── server.py            # TunnelServer SDK (FastAPI router)
├── client.py            # TunnelClient SDK
├── config.py            # Configuration (Pydantic Settings)
├── database.py          # SQLAlchemy async database manager
├── repository.py        # Data access layer
├── models.py            # SQLAlchemy ORM models
├── cli.py               # Click-based CLI tool
└── app.py               # Standalone FastAPI app factory
```

Key components:
- **TunnelServer**: Main server class that manages WebSocket connections, handles HTTP forwarding, and maintains tunnel state
- **TunnelManager**: Manages active connections and pending requests (in-memory state)
- **ActiveConnection**: Represents a connected tunnel client with websocket, tunnel_id, domain
- **PendingRequest / PendingStreamRequest**: Futures/queues for tracking requests waiting for responses

### TypeScript Implementation Structure

```
typescript/src/
├── protocol.ts          # Message definitions (TypeScript interfaces)
├── client.ts            # TunnelClient SDK
├── cli.ts               # Commander-based CLI tool
└── index.ts             # Exports
```

### Database and Migrations

- Uses **Alembic** for migrations (located in `python/alembic/`)
- SQLAlchemy async with support for SQLite (default), MySQL, PostgreSQL
- Default database: `sqlite+aiosqlite:///./data/tunnels.db`
- When modifying models in `models.py`, create new migration: `alembic revision --autogenerate -m "description"`
- Apply migrations: `alembic upgrade head`

## Common Commands

### Python Development

```bash
cd python

# Create the locked environment (.venv from uv.lock, including the `dev` dependency group) — same as CI
uv sync

# Run linting (ruff)
ruff check tunely

# Run tests — always through uv (or an activated .venv), never with the bare system python
uv run pytest

# Run specific test file
uv run pytest tests/test_server.py

# Run tests with coverage
uv run pytest --cov=tunely

# Database migrations
uv run alembic revision --autogenerate -m "description"
uv run alembic upgrade head

# Run example showcase
cd examples && python demo.py

# Run standalone server
tunely server --port 8080

# Run CLI client
tunely connect --server ws://localhost:8080/ws/tunnel --token tun_xxx --target http://localhost:8090
```

Always run Python tooling through `uv run` (or an activated `python/.venv`). The bare system interpreter also loads unrelated packages from the user site (`~/.local/lib/python3.x/site-packages`); with newer `starlette`/`anyio` than `uv.lock` there, `tests/test_server_072_version.py` has been seen to hang indefinitely inside `TestClient.__exit__` (intermittently), so the whole run stalls instead of failing.

### TypeScript Development

```bash
cd typescript

# Install dependencies
pnpm install

# Build
pnpm build

# Watch mode
pnpm dev

# Run tests
pnpm test

# Run CLI (after building)
node dist/cli.js connect --server ws://localhost:8080/ws/tunnel --token tun_xxx --target http://localhost:8090
```

### Admin Console

```bash
cd admin-console

# Install dependencies
pnpm install

# Dev server
pnpm dev

# Build for production
pnpm build

# Preview production build
pnpm preview

# Run tests
pnpm test

# Type checking
pnpm typecheck
```

## Important Implementation Details

### SSE (Server-Sent Events) Flow

When the client detects `Content-Type: text/event-stream`:
1. Client sends `StreamStartMessage` with status and headers
2. Client sends multiple `StreamChunkMessage` for each SSE data chunk
3. Client sends `StreamEndMessage` when stream completes

On the server side, use `TunnelServer.forward_stream()` which returns an `AsyncIterator` yielding `StreamStartMessage`, `StreamChunkMessage`, or `StreamEndMessage`.

### Connection Protection

By default, the server prevents duplicate connections with the same token. A client can use the `--force` flag (CLI) or `force: true` (SDK) to disconnect existing connections and establish a new one.

### Request Matching

The `id` field in messages is critical for matching requests to responses:
- Server generates unique request ID and sends in `TunnelRequest`
- Client must return the same ID in `TunnelResponse` or stream messages
- Server uses this ID to resolve the `asyncio.Future` or push to the `asyncio.Queue`

### Error Handling

Common error scenarios:
- **Authentication failures**（无效 token / 隧道禁用 / 已在线拒绝 / 非 auth 首包）：已落地——现行代码统一返回 `AuthErrorMessage`（`error: "Authentication failed"`，`code: "auth_failed"`）并经同一随机延迟后关闭（探测去特征化，见 `docs/PROBE_HARDENING.md`）
- **Target service unavailable**: Return `TunnelResponse` with status 503 and error message
- **Timeout**: Return `TunnelResponse` with status 504
- **Connection lost**: Server cleans up pending requests after timeout

## Testing Strategy

- Python tests use `pytest` with `pytest-asyncio` for async tests, run from `python/` as `uv run pytest`
- TypeScript tests use `vitest`
- Admin console uses `vitest` with `@testing-library/react`
- Repository tests mock database with SQLite in-memory
- Server tests use WebSocket test clients

## Protocol Synchronization

When updating the protocol:
1. Update `python/tunely/protocol.py` (Pydantic models)
2. Update `typescript/src/protocol.ts` (TypeScript interfaces)
3. Update `docs/PROTOCOL.md` documentation
4. Increment protocol version in both files

## Version Information

- Python package version: `0.12.0` (in `python/pyproject.toml`；`tunely/__init__.py` 的 `__version__` 须同步)
- TypeScript package version: `0.5.0` (in `typescript/package.json`；`src/version.ts` 的 `CLIENT_VERSION` 由一致性测试守住)
- Rust package version: `0.6.0` (in `rust/Cargo.toml`；代码经 `env!("CARGO_PKG_VERSION")` 取用，无第二处硬编码)
- Current protocol version: `2` (能力协商 + 二进制分帧，帧头 `FRAME_PROTOCOL_VERSION = 0x02`；SSE 为 v1.1 引入，见 `docs/PROTOCOL_V2.md`)
