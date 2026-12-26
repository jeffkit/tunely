"""
多租户自助控制台 API（Console v2）

权威契约：docs/CONSOLE_MULTITENANT.md（v1）。本模块实现契约 §5 的全部端点：

租户面（会话 cookie 鉴权）：
- POST /api/console/register           邀请码注册
- POST /api/console/login              登录（失败固定延迟防爆破 + IP/账号限流锁定）
- POST /api/console/logout             登出（清 cookie）
- GET  /api/console/me                 当前用户
- GET  /api/console/tunnels            我的隧道列表（不含 token）
- POST /api/console/tunnels            创建隧道（配额/域名冲突 409；token 明文仅此处返回）
- POST /api/console/tunnels/{domain}/rotate-token   轮换 token（旧 token 失效 + 踢连接）
- DELETE /api/console/tunnels/{domain} 删除隧道（断开在线连接）
- GET  /api/console/entry              接入说明模板（供前端渲染二维码）

管理面（契约 v1.1 §5：admin key **或** role=admin 会话，二选一）：
- GET   /api/console/admin/users                 列出用户（含 tunnel_count）
- PATCH /api/console/admin/users/{username}      禁用/启用、调整角色（self_lockout 保护）
- POST  /api/console/admin/invites               签发邀请码（可选 role，默认 tenant）

安全决策（契约 §3/§4/§5）：
- 密码哈希 stdlib hashlib.scrypt（n=2^14, r=8, p=1，16B 随机盐），
  存储格式 `scrypt$n$r$p$salt$hash`（hex）。
- 会话为无状态 HMAC-SHA256 签名 cookie（不建 session 表）：
  `console_session`，载荷 {u, r, exp}，Max-Age 7 天，
  HttpOnly; SameSite=Lax; Path=/（Secure 交给部署层 TLS 终止处）。
- 所有权：tenant 只能触碰 owner_id == 自己 的隧道，越权一律 404（不泄露存在性）。
- token 明文只在 create / rotate-token 响应出现。
- 登录失败固定延迟（console_login_failure_delay，默认 1s），用户名不存在与
  密码错误/账号禁用走同一错误路径，不泄露账号存在性。
- 登录限流（场景 #21）：按来源 IP 与按账号双维度滑动窗口计数
  （console_login_max_failures/window_seconds/lockout_seconds），超限锁定期间
  429 too_many_attempts（Retry-After）。scrypt 校验经 anyio.to_thread 在线程池
  执行（同步跑会阻塞事件循环拖停隧道数据面）；用户名不存在时跑同参数 dummy
  scrypt，消除账号存在性时序差。
  来源地址只认连接对端（tunely#35）：应用不解析 X-Forwarded-For——部署在反代之后时
  由 uvicorn 的代理头处理取真实来访地址；对端是回环/未指定地址时跳过按来源的维度。

错误统一 `{"error": {"code", "message"}}`（ConsoleError + app 级 handler，
只对控制台抛出的 ConsoleError 生效，不影响既有 admin 通道的错误形状）。

entry 模板约定：qr.url/desktop 中的 `{domain}`/`{token}`/`{target}` 为占位符，
由前端用实际隧道域名（prefix + "." + entry_base 的 host）、create/rotate 响应中的
token 明文、以及租户目标服务地址替换后再编码二维码（契约 §6）。
"""

import asyncio
import base64
import hashlib
import hmac
import ipaddress
import json
import logging
import re
import secrets
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import TYPE_CHECKING, Any, TypeVar

import anyio.to_thread
from fastapi import APIRouter, Header, Request, Response
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from sqlalchemy import select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from .config import TunnelServerConfig
from .models import Invite, Tunnel, User
from .repository import TunnelRepository

if TYPE_CHECKING:
    from .server import TunnelServer

logger = logging.getLogger(__name__)

# ============== 常量与校验规则（契约 §3） ==============

USERNAME_PATTERN = re.compile(r"^[a-z0-9_-]{3,32}$")
# 隧道前缀：与 TunnelServer.DOMAIN_PATTERN 同宽度（1-63），收敛为小写（Host 头大小写敏感）
PREFIX_PATTERN = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")

# 合法角色（契约 v1.1 §2）
_VALID_ROLES = {"tenant", "admin"}

PASSWORD_MIN_LENGTH = 8
PASSWORD_MAX_LENGTH = 128

# scrypt 参数（契约 §3：n=2^14, r=8, p=1，16B 盐）
_SCRYPT_N = 2**14
_SCRYPT_R = 8
_SCRYPT_P = 1
_SCRYPT_SALT_BYTES = 16
_SCRYPT_DKLEN = 64

# 邀请码字符表（去掉 0/o/1/l/i 等易混淆字符，可读格式如 dsh-x7k2-9f3a）
_INVITE_ALPHABET = "23456789abcdefghjkmnpqrstuvwxyz"


def _utcnow_naive() -> datetime:
    """naive UTC 时间戳（DB 列为无时区 DATETIME，统一存 UTC）"""
    return datetime.now(timezone.utc).replace(tzinfo=None)


# ============== 密码哈希（契约 §3） ==============


def hash_password(password: str) -> str:
    """scrypt 哈希，格式 `scrypt$n$r$p$salt$hash`（均 hex）"""
    salt = secrets.token_bytes(_SCRYPT_SALT_BYTES)
    digest = hashlib.scrypt(
        password.encode("utf-8"),
        salt=salt,
        n=_SCRYPT_N,
        r=_SCRYPT_R,
        p=_SCRYPT_P,
        dklen=_SCRYPT_DKLEN,
    )
    return (
        f"scrypt${_SCRYPT_N}${_SCRYPT_R}${_SCRYPT_P}"
        f"${salt.hex()}${digest.hex()}"
    )


def verify_password_sync(password: str, stored: str) -> bool:
    """校验密码（格式不符/解析失败一律 False，常数时间比较）"""
    try:
        algo, n, r, p, salt_hex, hash_hex = stored.split("$")
        if algo != "scrypt":
            return False
        digest = hashlib.scrypt(
            password.encode("utf-8"),
            salt=bytes.fromhex(salt_hex),
            n=int(n),
            r=int(r),
            p=int(p),
            dklen=len(bytes.fromhex(hash_hex)),
        )
        return hmac.compare_digest(digest.hex(), hash_hex)
    except (ValueError, TypeError):
        return False


# 与真实存储格式同形的占位哈希：用户不存在/格式不符时也跑一遍同参数 scrypt，
# 消除「跑不跑 KDF」的时序差（账号存在性枚举 oracle）
_DUMMY_PASSWORD_HASH = hash_password("dummy-password-for-timing")

# scrypt 单次 ~40-60ms CPU + 16MiB 内存（n=2^14），在事件循环里同步跑：
# 少量并发登录即可拖停同进程的隧道数据面（场景 #21）。必须在线程池执行。
async def hash_password_async(password: str) -> str:
    return await anyio.to_thread.run_sync(hash_password, password)


async def verify_password_async(password: str, stored: str | None) -> bool:
    """有存储哈希才可能通过；没有时只跑一遍同参数占位 scrypt（线程池），恒返回 False。

    占位哈希对应的口令是源码里的固定值——拿它的比对结果当认证结果，等于给
    「账号不存在 / 已禁用」留一把万能钥匙（2ddf8df 引入的回归，本函数封死）。
    """
    if stored:
        return await anyio.to_thread.run_sync(verify_password_sync, password, stored)
    await anyio.to_thread.run_sync(verify_password_sync, password, _DUMMY_PASSWORD_HASH)
    return False


# ============== 登录限流（滑动窗口 + 锁定，按 IP / 按账号） ==============


# 计数表与锁定表的条目上限（tunely#35）：账号名与来源地址都来自请求，不能让它们把内存撑大。
_LOGIN_TRACKED_KEYS_MAX = 10_000


class LoginThrottle:
    """登录失败限速器（进程内内存态）

    双维度独立计数：来源地址（由 _login_client_ip 解析，分辨不出时为 None）与账号名。
    任一维度窗口内失败数达上限即锁定该维度（429），锁定到期自动解除。登录成功
    不清零任何计数——一次成功不能替同一来源或同一账号洗白之前的失败。
    固定 1s 失败延迟是 await sleep——并发下形同虚设，此处才是真正的爆破限速。

    计数表与锁定表有条目上限：超限先清掉已滑出窗口/已到期的键，仍超限则淘汰
    最久没再失败的键（锁定表淘汰最早到期的锁）。
    """

    def __init__(
        self,
        max_failures: int,
        window_seconds: float,
        lockout_seconds: float,
    ):
        self._max_failures = max_failures
        self._window = window_seconds
        self._lockout = lockout_seconds
        # key → [(失败时刻, ...), ...]；key 形如 "ip:1.2.3.4" / "user:alice"
        self._failures: dict[str, list[float]] = {}
        # key → 锁定到期时刻
        self._locked_until: dict[str, float] = {}
        self._lock = asyncio.Lock()
        self._max_keys = _LOGIN_TRACKED_KEYS_MAX

    def _locked_pop(self, key: str, now: float) -> None:
        """锁定到期 → 清锁定标记；失败计数由窗口过滤自然过期，不在此删"""
        if key in self._locked_until and self._locked_until[key] <= now:
            self._locked_until.pop(key, None)

    async def check(self, ip: str | None, username: str | None) -> None:
        """登录前置检查：IP 或账号任一被锁定 → 429 retry_after"""
        if self._max_failures <= 0:
            return
        now = time.monotonic()
        async with self._lock:
            for key in self._keys(ip, username):
                self._locked_pop(key, now)
                until = self._locked_until.get(key)
                if until is not None and until > now:
                    raise ConsoleError(
                        429,
                        "too_many_attempts",
                        "尝试过于频繁，请稍后再试",
                        retry_after=int((until - now) // 1) + 1,
                    )

    async def record_failure(self, ip: str | None, username: str | None) -> None:
        """记录一次失败；任一维度窗口内计数达上限 → 锁定该维度"""
        if self._max_failures <= 0:
            return
        now = time.monotonic()
        async with self._lock:
            for key in self._keys(ip, username):
                self._locked_pop(key, now)
                timestamps = [t for t in self._failures.get(key, []) if t > now - self._window]
                timestamps.append(now)
                self._failures[key] = timestamps
                if len(timestamps) >= self._max_failures:
                    self._locked_until[key] = now + self._lockout
                    self._failures.pop(key, None)
                    logger.warning(
                        "控制台登录锁定: %s（窗口 %.0fs 内失败 %d 次，锁定 %.0fs）",
                        key,
                        self._window,
                        self._max_failures,
                        self._lockout,
                    )
            self._trim(now)

    @property
    def tracked_keys(self) -> int:
        """当前记着的失败计数键数（测试与观测用）"""
        return len(self._failures)

    def _trim(self, now: float) -> None:
        """计数表/锁定表超限时收缩（调用方需持锁）"""
        if len(self._failures) > self._max_keys:
            horizon = now - self._window
            for key in [k for k, ts in self._failures.items() if ts[-1] <= horizon]:
                self._failures.pop(key, None)
            overflow = len(self._failures) - self._max_keys
            if overflow > 0:
                oldest = sorted(self._failures.items(), key=lambda item: item[1][-1])
                for key, _ in oldest[:overflow]:
                    self._failures.pop(key, None)
        if len(self._locked_until) > self._max_keys:
            for key in [k for k, until in self._locked_until.items() if until <= now]:
                self._locked_until.pop(key, None)
            overflow = len(self._locked_until) - self._max_keys
            if overflow > 0:
                soonest = sorted(self._locked_until.items(), key=lambda item: item[1])
                for key, _ in soonest[:overflow]:
                    self._locked_until.pop(key, None)

    def _keys(self, ip: str | None, username: str | None) -> list[str]:
        keys = []
        if ip:
            keys.append(f"ip:{ip}")
        if username:
            keys.append(f"user:{username}")
        return keys


def _login_client_ip(request: Request) -> str | None:
    """登录限流用的来源地址；分辨不出终端地址时返回 None（这一维度不计数）。

    只认连接对端，不解析 X-Forwarded-For（tunely#35）：该头的首跳是客户端自己填的，
    按它计数等于没有按来源限流。部署在反代之后时由 uvicorn 的代理头中间件改写
    对端地址（默认信任 127.0.0.1，取其中最右侧的非信任地址），应用拿到的已经是
    真实来访地址。
    """
    try:
        peer = request.client.host if request.client else None
    except Exception:
        peer = None
    return _end_user_address(peer) if peer else None


def _end_user_address(host: str) -> str | None:
    """回环/未指定地址 → None；不是 IP 字面量的原样返回（测试客户端、unix socket 等）。

    对端是回环地址意味着请求来自本机反代、又没带来访者信息——这时所有用户会落进
    同一个桶，任何人十次失败就能把所有人锁在门外，所以宁可不按来源计数。
    """
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        return host
    return None if address.is_loopback or address.is_unspecified else host


# ============== 无状态 HMAC 会话 cookie（契约 §4） ==============


class ConsoleSessionManager:
    """`console_session` cookie 的签发/校验

    载荷 `{u: username, r: role, exp: unix_ts}`，JSON → base64url，
    HMAC-SHA256 签名（`payload.sig`）。无服务端状态，改密码/禁用后旧会话
    仍持有效签名，由 me/tunnels 每请求查库 disabled 拦截（契约 §5 me disabled → 403）。
    """

    COOKIE_NAME = "console_session"
    MAX_AGE_SECONDS = 7 * 24 * 3600  # 7 天（契约 §4）

    def __init__(self, secret: bytes):
        self._secret = secret

    def issue(self, username: str, role: str, now: float | None = None) -> str:
        current = time.time() if now is None else now
        payload = {
            "u": username,
            "r": role,
            "exp": int(current + self.MAX_AGE_SECONDS),
        }
        raw = json.dumps(payload, separators=(",", ":"), sort_keys=True).encode("utf-8")
        payload_b64 = self._b64encode(raw)
        sig = hmac.new(self._secret, payload_b64, hashlib.sha256).hexdigest()
        return f"{payload_b64.decode('ascii')}.{sig}"

    def verify(self, token: str | None) -> dict[str, Any] | None:
        """校验签名与有效期；无效返回 None"""
        if not token or "." not in token:
            return None
        payload_b64, _, sig = token.rpartition(".")
        expected = hmac.new(
            self._secret, payload_b64.encode("ascii", errors="ignore"), hashlib.sha256
        ).hexdigest()
        if not hmac.compare_digest(sig, expected):
            return None
        try:
            payload = json.loads(self._b64decode(payload_b64))
        except (ValueError, UnicodeDecodeError):
            return None
        if not isinstance(payload, dict):
            return None
        exp = payload.get("exp")
        if not isinstance(exp, (int, float)) or exp < time.time():
            return None
        if not isinstance(payload.get("u"), str) or not isinstance(payload.get("r"), str):
            return None
        return payload

    def set_cookie(self, response: Response, token: str) -> None:
        # HttpOnly/SameSite=Lax/Path=/（契约 §4）；Secure 交给部署层 TLS 终止处加
        response.set_cookie(
            self.COOKIE_NAME,
            token,
            max_age=self.MAX_AGE_SECONDS,
            httponly=True,
            samesite="lax",
            path="/",
        )

    def clear_cookie(self, response: Response) -> None:
        response.delete_cookie(self.COOKIE_NAME, path="/")

    @staticmethod
    def _b64encode(raw: bytes) -> bytes:
        return base64.urlsafe_b64encode(raw).rstrip(b"=")

    @staticmethod
    def _b64decode(data: str) -> bytes:
        padding = "=" * (-len(data) % 4)
        return base64.urlsafe_b64decode(data + padding)


def resolve_session_secret(config: TunnelServerConfig) -> bytes:
    """解析会话签名密钥（契约 §4：server 既有 secret 文件机制，无则配置项）

    优先级：console_session_secret > console_session_secret_file（无文件则
    生成并写回，重启后会话连续）> 进程内随机（重启后全部会话失效，打警告）。
    """
    if config.console_session_secret:
        return config.console_session_secret.encode("utf-8")

    if config.console_session_secret_file:
        path = Path(config.console_session_secret_file)
        if path.is_file():
            text = path.read_text(encoding="utf-8").strip()
            if text:
                return text.encode("utf-8")
        generated = secrets.token_hex(32)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(generated + "\n", encoding="utf-8")
        logger.info(f"已生成控制台会话密钥文件: {path}")
        return generated.encode("utf-8")

    logger.warning(
        "console_session_secret 未配置：控制台会话使用进程内随机密钥，重启后所有会话失效；"
        "生产部署请设置 WS_TUNNEL_CONSOLE_SESSION_SECRET（或 *_FILE）"
    )
    return secrets.token_bytes(32)


# ============== 统一错误（契约 §5：{"error": {"code","message"}}） ==============


class ConsoleError(Exception):
    """控制台 API 业务错误；经 console_error_handler 渲染为统一错误形状"""

    def __init__(
        self, status_code: int, code: str, message: str, retry_after: int | None = None
    ):
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message
        self.retry_after = retry_after


async def console_error_handler(request: Request, exc: ConsoleError) -> JSONResponse:
    headers = {"Retry-After": str(exc.retry_after)} if exc.retry_after else None
    return JSONResponse(
        status_code=exc.status_code,
        content={"error": {"code": exc.code, "message": exc.message}},
        headers=headers,
    )


_TModel = TypeVar("_TModel", bound=BaseModel)


async def _parse_body(request: Request, model: type[_TModel]) -> _TModel:
    """解析 JSON 请求体；非法 JSON/字段错误统一 400（不走 FastAPI 422 形状）"""
    try:
        raw = await request.json()
    except Exception:
        raise ConsoleError(400, "bad_request", "请求体必须是合法 JSON")
    try:
        return model.model_validate(raw)
    except ValidationError as e:
        detail = e.errors()[0].get("msg", "invalid")
        raise ConsoleError(400, "bad_request", f"请求体字段不合法: {detail}")


# ============== 请求模型 ==============


class RegisterRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    username: str
    password: str
    invite_code: str


class LoginRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    username: str
    password: str


class CreateTunnelByTenantRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    prefix: str


class AdminUserPatchRequest(BaseModel):
    """PATCH /admin/users/{username} 请求体（契约 v1.1：至少提供一项）"""

    model_config = ConfigDict(extra="forbid")
    disabled: bool | None = None
    role: str | None = None


class AdminInviteCreateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    max_uses: int = Field(default=1, ge=1, le=1000)
    expires_days: float | None = Field(default=None, gt=0, le=3650)
    role: str = "tenant"  # 契约 v1.1：受邀角色，默认 tenant；合法性在端点内校验（自定义错误形状）


# ============== 用户/邀请码数据访问 ==============


class UserRepository:
    """users 表数据访问"""

    def __init__(self, session: AsyncSession):
        self.session = session

    async def get_by_username(self, username: str) -> User | None:
        result = await self.session.execute(
            select(User).where(User.username == username)
        )
        return result.scalar_one_or_none()

    async def create(self, username: str, password_hash: str, role: str = "tenant") -> User:
        user = User(username=username, password_hash=password_hash, role=role)
        self.session.add(user)
        await self.session.flush()
        return user

    async def list_all(self) -> list[User]:
        result = await self.session.execute(select(User).order_by(User.id))
        return list(result.scalars().all())

    async def update_profile(self, username: str, values: dict) -> bool:
        """更新用户的 disabled/role 等字段（PATCH 管理 API 用）"""
        from sqlalchemy import update as sql_update

        result = await self.session.execute(
            sql_update(User).where(User.username == username).values(**values)
        )
        return result.rowcount > 0


class InviteRepository:
    """invites 表数据访问"""

    def __init__(self, session: AsyncSession):
        self.session = session

    async def get_by_code(self, code: str) -> Invite | None:
        result = await self.session.execute(select(Invite).where(Invite.code == code))
        return result.scalar_one_or_none()

    async def create(
        self,
        code: str,
        created_by: str = "admin",
        max_uses: int = 1,
        expires_at: datetime | None = None,
        role: str = "tenant",
    ) -> Invite:
        invite = Invite(
            code=code,
            created_by=created_by,
            role=role,
            max_uses=max_uses,
            used_count=0,
            expires_at=expires_at,
        )
        self.session.add(invite)
        await self.session.flush()
        return invite

    async def consume(self, code: str) -> bool:
        """原子消耗一次使用额度（带 used_count < max_uses 守卫，防并发超发）"""
        result = await self.session.execute(
            update(Invite)
            .where(Invite.code == code, Invite.used_count < Invite.max_uses)
            .values(used_count=Invite.used_count + 1)
        )
        return result.rowcount > 0


def generate_invite_code() -> str:
    """可读邀请码：xxxx-xxxx（去易混淆字符表）"""
    rng = secrets.SystemRandom()

    def part() -> str:
        return "".join(rng.choice(_INVITE_ALPHABET) for _ in range(4))

    return f"{part()}-{part()}"


def invite_is_expired(invite: Invite, now: datetime | None = None) -> bool:
    current = now or _utcnow_naive()
    return invite.expires_at is not None and invite.expires_at < current


# ============== 路由构建 ==============


def mount_console_api(app: Any, server: "TunnelServer") -> None:
    """把控制台路由挂载进 FastAPI app 并注册统一错误 handler（app.py 调用）"""
    app.include_router(build_console_router(server))
    app.add_exception_handler(ConsoleError, console_error_handler)


def build_console_router(server: "TunnelServer") -> APIRouter:
    """构建 /api/console 路由（绑定 TunnelServer 实例：db/manager/config/审计）"""
    config = server.config
    sessions = ConsoleSessionManager(resolve_session_secret(config))
    login_throttle = LoginThrottle(
        max_failures=config.console_login_max_failures,
        window_seconds=config.console_login_window_seconds,
        lockout_seconds=config.console_login_lockout_seconds,
    )
    router = APIRouter(prefix="/api/console", tags=["Console"])

    def _require_db():
        if server.db is None:
            raise ConsoleError(500, "server_error", "数据库未初始化")
        return server.db

    def _session_payload(request: Request) -> dict[str, Any]:
        token = request.cookies.get(ConsoleSessionManager.COOKIE_NAME)
        payload = sessions.verify(token)
        if payload is None:
            raise ConsoleError(401, "unauthorized", "会话无效或已过期")
        return payload

    async def _require_active_user(request: Request) -> User:
        """会话 → 用户；签名有效但用户已删除 → 401，已禁用 → 403"""
        payload = _session_payload(request)
        db = _require_db()
        async with db.session() as session:
            user = await UserRepository(session).get_by_username(payload["u"])
        if user is None:
            raise ConsoleError(401, "unauthorized", "用户不存在或已删除")
        if user.disabled:
            raise ConsoleError(403, "account_disabled", "账号已被禁用")
        return user

    async def _authorize_admin(request: Request, x_api_key: str | None) -> User | None:
        """管理端点鉴权（契约 v1.1 §5）：admin key **或** role=admin 会话，二选一

        返回经会话鉴权通过的 admin 用户；走 admin key 通道时返回 None（无身份，
        self_lockout 不适用）。admin key 语义与既有 admin 通道一致：未配置 key =
        内网模式放行；配置则常数时间比较。admin 会话每请求查库校验 role+disabled
        （降级/禁用即时生效，不信任会话载荷里的 r 字段）。
        """
        if server.config.admin_api_key is None:
            # 内网模式（未配置 key）：与既有 admin 通道语义一致放行，无身份
            return None
        if x_api_key and hmac.compare_digest(x_api_key, server.config.admin_api_key):
            return None
        # key 缺失/错误 → 尝试 admin 会话（二选一：会话通过即可）
        user = await _require_active_user(request)
        if user.role != "admin":
            raise ConsoleError(403, "forbidden", "需要 admin 角色")
        return user

    async def _get_owned_tunnel(user: User, domain: str) -> Tunnel:
        """取 user 所有的隧道；不存在或非本人 → 一律 404（不泄露存在性，契约 §5）"""
        db = _require_db()
        async with db.session() as session:
            tunnel = await TunnelRepository(session).get_by_domain(domain)
        if tunnel is None or tunnel.owner_id != user.id:
            raise ConsoleError(404, "not_found", "隧道不存在")
        return tunnel

    # ---------- 注册 ----------

    @router.post("/register", status_code=201)
    async def register(request: Request) -> Response:
        body = await _parse_body(request, RegisterRequest)
        if not USERNAME_PATTERN.match(body.username or ""):
            raise ConsoleError(
                400, "invalid_username", "用户名须为 3-32 位小写字母/数字/下划线/连字符"
            )
        if not (PASSWORD_MIN_LENGTH <= len(body.password or "") <= PASSWORD_MAX_LENGTH):
            raise ConsoleError(
                400,
                "invalid_password",
                f"密码长度须为 {PASSWORD_MIN_LENGTH}-{PASSWORD_MAX_LENGTH} 位",
            )
        invite_code = (body.invite_code or "").strip()
        if not invite_code:
            raise ConsoleError(400, "invite_invalid", "邀请码无效")

        db = _require_db()
        async with db.session() as session:
            users = UserRepository(session)
            invites = InviteRepository(session)

            if await users.get_by_username(body.username) is not None:
                raise ConsoleError(409, "username_taken", "用户名已被占用")

            invite = await invites.get_by_code(invite_code)
            if invite is None:
                raise ConsoleError(400, "invite_invalid", "邀请码无效")
            if invite_is_expired(invite):
                raise ConsoleError(400, "invite_expired", "邀请码已过期")
            # 原子消耗（used_count+1 带守卫）；用尽/并发抢完 → invite_exhausted
            if not await invites.consume(invite_code):
                raise ConsoleError(400, "invite_exhausted", "邀请码已被用尽")

            # 契约 v1.1：注册按邀请码签发角色落 users.role（tenant 默认 / admin 受邀管理员）
            user = await users.create(
                body.username, await hash_password_async(body.password), role=invite.role
            )
            # session 上下文退出时统一 commit（失败整体回滚，含消耗额度）

        return JSONResponse(
            status_code=201, content={"username": user.username, "role": user.role}
        )

    # ---------- 登录 / 登出 / me ----------

    @router.post("/login")
    async def login(request: Request) -> Response:
        body = await _parse_body(request, LoginRequest)
        username = (body.username or "").strip()
        ip = _login_client_ip(request)
        await login_throttle.check(ip, username)

        db = _require_db()
        authenticated: User | None = None
        async with db.session() as session:
            user = await UserRepository(session).get_by_username(username)
            # 账号不存在或已禁用时也跑同参数 dummy scrypt（线程池），消除账号存在性时序差；
            # 这两种情形一律不认证（verify_password_async 无存储哈希时恒为 False）
            if user is not None and not user.disabled:
                ok = await verify_password_async(body.password or "", user.password_hash)
            else:
                ok = await verify_password_async(body.password or "", None)
            if user is not None and not user.disabled and ok:
                authenticated = user

        if authenticated is None:
            # 固定延迟防爆破（契约 §4）；不存在/密码错/被禁用同路径，不泄露账号状态
            delay = config.console_login_failure_delay
            if delay and delay > 0:
                await asyncio.sleep(delay)
            await login_throttle.record_failure(ip, username)
            raise ConsoleError(401, "invalid_credentials", "用户名或密码错误")

        response = JSONResponse(
            content={"username": authenticated.username, "role": authenticated.role}
        )
        sessions.set_cookie(response, sessions.issue(authenticated.username, authenticated.role))
        return response

    @router.post("/logout", status_code=204)
    async def logout(request: Request) -> Response:
        _session_payload(request)  # 会话无效 → 401
        response = Response(status_code=204)
        sessions.clear_cookie(response)
        return response

    @router.get("/me")
    async def me(request: Request) -> dict:
        payload = _session_payload(request)
        db = _require_db()
        async with db.session() as session:
            user = await UserRepository(session).get_by_username(payload["u"])
        if user is None:
            raise ConsoleError(401, "unauthorized", "用户不存在或已删除")
        if user.disabled:
            raise ConsoleError(403, "account_disabled", "账号已被禁用")
        return {"username": user.username, "role": user.role, "disabled": False}

    # ---------- 隧道自助管理 ----------

    @router.get("/tunnels")
    async def list_my_tunnels(request: Request) -> list[dict]:
        user = await _require_active_user(request)
        db = _require_db()
        async with db.session() as session:
            tunnels = await TunnelRepository(session).list_by_owner(user.id)
        # 契约 §5：不含 token；online/流量与 admin 通道同源（manager 内存统计）
        return [
            {
                "domain": t.domain,
                "created_at": t.created_at.isoformat() if t.created_at else None,
                "online": server.manager.is_connected(t.domain),
                "last_seen_at": (
                    t.last_connected_at.isoformat() if t.last_connected_at else None
                ),
                "bytes_in": server._tunnel_byte_stats(t.domain)["bytes_in"],
                "bytes_out": server._tunnel_byte_stats(t.domain)["bytes_out"],
            }
            for t in tunnels
        ]

    @router.post("/tunnels", status_code=201)
    async def create_my_tunnel(request: Request) -> Response:
        user = await _require_active_user(request)
        body = await _parse_body(request, CreateTunnelByTenantRequest)
        prefix = (body.prefix or "").strip().lower()
        if not PREFIX_PATTERN.match(prefix):
            raise ConsoleError(
                400,
                "invalid_prefix",
                "前缀须为 1-63 位小写字母/数字/连字符，且以字母或数字开头结尾",
            )

        quota = config.console_tunnels_per_user
        db = _require_db()
        async with db.session() as session:
            repo = TunnelRepository(session)
            if quota <= 0 or await repo.count_by_owner(user.id) >= quota:
                raise ConsoleError(409, "quota_exceeded", f"隧道数量已达配额（{quota}）")
            if await repo.get_by_domain(prefix) is not None:
                raise ConsoleError(409, "domain_taken", "该域名前缀已被占用")
            # 0.11 起新隧道恒为 tcp（与 admin 通道一致，docs/MIGRATION_TCP_ONLY.md §4.4）
            tunnel = await repo.create(domain=prefix, owner_id=user.id, mode="tcp")
            token = tunnel.token
            await session.commit()

        # 审计在提交后写（SQLite 同库第二会话会被未提交写锁阻塞，见 server._delete_tunnel 注释）
        from .server import _client_ip

        await server._record_audit(
            "create",
            domain=tunnel.domain,
            detail="mode=tcp;via=console",
            source_ip=_client_ip(request),
        )
        # token 明文仅 create / rotate-token 响应返回（契约 §5）
        return JSONResponse(
            status_code=201, content={"domain": tunnel.domain, "token": token}
        )

    @router.post("/tunnels/{domain}/rotate-token", status_code=201)
    async def rotate_my_token(domain: str, request: Request) -> Response:
        user = await _require_active_user(request)
        tunnel = await _get_owned_tunnel(user, domain)

        db = _require_db()
        async with db.session() as session:
            new_token = await TunnelRepository(session).regenerate_token(tunnel.domain)
            if new_token is None:
                raise ConsoleError(404, "not_found", "隧道不存在")
            await session.commit()

        # 旧 token 立即失效：断开存量连接（复用 server 现有 ActiveConnection 管理路径）
        await server._close_tunnel_connection(tunnel.domain, reason="token rotated")

        from .server import _client_ip

        await server._record_audit(
            "regenerate",
            domain=tunnel.domain,
            detail="rotated;via=console",
            source_ip=_client_ip(request),
        )
        return JSONResponse(
            status_code=201, content={"domain": tunnel.domain, "token": new_token}
        )

    @router.delete("/tunnels/{domain}", status_code=204)
    async def delete_my_tunnel(domain: str, request: Request) -> Response:
        user = await _require_active_user(request)
        tunnel = await _get_owned_tunnel(user, domain)

        db = _require_db()
        async with db.session() as session:
            deleted = await TunnelRepository(session).delete(tunnel.domain)
            if not deleted:
                raise ConsoleError(404, "not_found", "隧道不存在")

        # 在线连接断开（契约 §5）
        await server._close_tunnel_connection(tunnel.domain, reason="tunnel revoked")

        from .server import _client_ip

        await server._record_audit(
            "delete",
            domain=tunnel.domain,
            detail="revoked;via=console",
            source_ip=_client_ip(request),
        )
        return Response(status_code=204)

    # ---------- 接入说明模板 ----------

    @router.get("/entry")
    async def entry(request: Request) -> dict:
        await _require_active_user(request)
        ws_url = config.ws_url or f"wss://{config.domain}{config.ws_path}"
        connect_cmd = f"tunely connect --server {ws_url} --token {{token}} --target {{target}}"
        return {
            "entry_base": f"https://{config.domain}",
            "qr": {
                "v": 1,
                "kind": "dsh-tunnel",
                "url": "https://{domain}",
                "desktop": connect_cmd,
                "note": "占位符 {domain}/{token}/{target} 由前端替换实际值后编码二维码",
            },
            "desktop_connect": connect_cmd,
        }

    # ---------- 管理面（契约 v1.1 §5：admin key 或 role=admin 会话，二选一） ----------

    @router.get("/admin/users")
    async def admin_list_users(
        request: Request,
        x_api_key: str | None = Header(None, alias="x-api-key"),
    ) -> list[dict]:
        await _authorize_admin(request, x_api_key)
        db = _require_db()
        async with db.session() as session:
            users = await UserRepository(session).list_all()
            tunnel_counts = await TunnelRepository(session).count_grouped_by_owner()
        # 契约 v1.1 形状：{id, username, role, disabled, created_at, tunnel_count}
        return [
            {
                "id": u.id,
                "username": u.username,
                "role": u.role,
                "disabled": u.disabled,
                "created_at": u.created_at.isoformat() if u.created_at else None,
                "tunnel_count": tunnel_counts.get(u.id, 0),
            }
            for u in users
        ]

    @router.patch("/admin/users/{username}")
    async def admin_patch_user(
        username: str,
        request: Request,
        x_api_key: str | None = Header(None, alias="x-api-key"),
    ) -> dict:
        session_admin = await _authorize_admin(request, x_api_key)
        body = await _parse_body(request, AdminUserPatchRequest)

        if body.role is not None and body.role not in _VALID_ROLES:
            raise ConsoleError(400, "invalid_role", "role 须为 tenant 或 admin")
        if body.disabled is None and body.role is None:
            raise ConsoleError(400, "bad_request", "至少提供 disabled 或 role 之一")

        # self_lockout（契约 v1.1 §5）：不可禁用/降级自己。
        # 仅会话通道有「自己」；admin key 通道无身份（服务器脚本），不受限。
        if session_admin is not None and session_admin.username == username:
            if body.disabled is True:
                raise ConsoleError(409, "self_lockout", "不可禁用自己的账号")
            if body.role is not None and body.role != "admin":
                raise ConsoleError(409, "self_lockout", "不可降级自己的角色")

        values: dict = {}
        if body.disabled is not None:
            values["disabled"] = body.disabled
        if body.role is not None:
            values["role"] = body.role

        db = _require_db()
        async with db.session() as session:
            ok = await UserRepository(session).update_profile(username, values)
        if not ok:
            raise ConsoleError(404, "not_found", "用户不存在")

        # 契约 v1.1：角色/禁用即时生效依赖每请求查库，此处无需吊销既有会话
        # （无状态会话不存可篡改状态，payload.r 不参与鉴权判定）。
        from .server import _client_ip

        await server._record_audit(
            "update",
            domain=None,
            detail=f"user:{username};{','.join(sorted(values))};via=console",
            source_ip=_client_ip(request),
        )
        return {"username": username, "role": body.role, "disabled": body.disabled}

    @router.post("/admin/invites")
    async def admin_create_invite(
        request: Request,
        x_api_key: str | None = Header(None, alias="x-api-key"),
    ) -> dict:
        await _authorize_admin(request, x_api_key)
        body = await _parse_body(request, AdminInviteCreateRequest)
        if body.role not in _VALID_ROLES:
            raise ConsoleError(400, "invalid_role", "role 须为 tenant 或 admin")
        expires_at = (
            _utcnow_naive() + timedelta(days=body.expires_days)
            if body.expires_days is not None
            else None
        )
        db = _require_db()
        # 码空间 ~3.6e10（30^8 分组），碰撞概率极低；仍做有限重试兜底唯一约束
        for _ in range(5):
            try:
                async with db.session() as session:
                    invite = await InviteRepository(session).create(
                        code=generate_invite_code(),
                        max_uses=body.max_uses,
                        expires_at=expires_at,
                        role=body.role,
                    )
                break
            except IntegrityError:
                continue
        else:
            raise ConsoleError(500, "server_error", "邀请码生成失败（碰撞重试耗尽）")

        return {"code": invite.code}

    return router
