"""HTTP fetcher for public endpoints and local dev servers, with SSRF guards and streaming resumable downloads."""
import errno
import hashlib
import ipaddress
import json
import os
import mimetypes
import re
import shutil
import socket
import ssl
import sys
import tempfile
import threading
import time
import urllib.request
import uuid
import zlib
from pathlib import Path
from urllib.parse import urljoin, urlsplit, urlunsplit

_OFFICE_DIR = str(Path(__file__).resolve().parent)
if _OFFICE_DIR not in sys.path:
    sys.path.insert(0, _OFFICE_DIR)

import httpx
from bs4 import BeautifulSoup
from project_space import (authorized_unbound_path, current_root, is_credential_path,
                           ordinary_path, state_directory, working_path, workstation_mode)
from reports import checked

MAX_BYTES = 5 * 1024 * 1024
BINARY_TYPES = {
    "application/pdf": ".pdf", "application/zip": ".zip", "application/x-zip-compressed": ".zip",
    "application/gzip": ".gz", "application/x-gzip": ".gz", "application/x-tar": ".tar",
    "application/x-7z-compressed": ".7z", "application/vnd.rar": ".rar", "application/x-rar-compressed": ".rar",
    "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "image/gif": ".gif",
    "image/bmp": ".bmp", "image/tiff": ".tiff", "image/svg+xml": ".svg", "image/avif": ".avif",
    "image/x-icon": ".ico", "image/vnd.microsoft.icon": ".ico",
    "application/msword": ".doc", "application/vnd.ms-excel": ".xls", "application/vnd.ms-powerpoint": ".ppt",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
    "application/vnd.ms-excel.sheet.macroenabled.12": ".xlsm",
    "application/vnd.oasis.opendocument.text": ".odt", "application/vnd.oasis.opendocument.spreadsheet": ".ods",
    "application/vnd.oasis.opendocument.presentation": ".odp",
}
PASSIVE_OFFICE_ZIP_TYPES = {".docx", ".xlsx", ".pptx", ".odt", ".ods", ".odp"}
MAX_OFFICE_PACKAGE_XML = 2 * 1024 * 1024
MAX_DOWNLOAD_BYTES = 2 * 1024 * 1024 * 1024  # 2 GiB streaming disk cap
MAX_REQUEST_BODY_BYTES = 2 * 1024 * 1024
MAX_MULTIPART_BODY_BYTES = 16 * 1024 * 1024
DEFAULT_IDLE_TIMEOUT = 60
ALLOWED_METHODS = ("GET", "POST", "PUT", "PATCH", "DELETE", "HEAD")
BODY_METHODS = ("POST", "PUT", "PATCH", "DELETE")
ALLOWED_FORMATS = ("text", "markdown", "raw_html")
SENSITIVE_REDIRECT_HEADERS = frozenset({"authorization", "proxy-authorization", "cookie"})
REDACTED_RESPONSE_HEADERS = frozenset({
    "set-cookie", "set-cookie2", "authorization", "proxy-authorization",
    "cookie", "x-api-key", "x-auth-token", "x-access-token", "x-csrf-token", "x-xsrf-token",
})
_SENSITIVE_HEADER_SUBSTR = ("cookie", "authorization", "auth-token", "api-key", "secret", "session-id", "csrf", "xsrf")
SYNTHETIC_NET = ipaddress.ip_network("198.18.0.0/15")
CGNAT_NET = ipaddress.ip_network("100.64.0.0/10")  # Tailscale CGNAT (Alibaba metadata 100.100.100.200 always blocked)
LINK_LOCAL_V4 = ipaddress.ip_network("169.254.0.0/16")  # Blocks AWS/GCP/Azure metadata 169.254.169.254
RFC1918_NETS = (
    ipaddress.ip_network("10.0.0.0/8"),
    ipaddress.ip_network("172.16.0.0/12"),
    ipaddress.ip_network("192.168.0.0/16"),
)
ULA_V6_NET = ipaddress.ip_network("fc00::/7")
BLOCKED_METADATA_IPS = {
    ipaddress.ip_address("169.254.169.254"),
    ipaddress.ip_address("100.100.100.200"),
    ipaddress.ip_address("fd00:ec2::254"),
}
BLOCKED_METADATA_HOSTS = {"metadata.google.internal", "metadata.goog"}
BLOCKED_LOCAL_PORTS = {3006}  # Legacy GeminiOffice proxy port strictly blocked
ALLOWED_LOOPBACK_HOSTS = {"localhost", "127.0.0.1", "::1"}
LOCAL_SUFFIXES = (".local", ".internal", ".localhost", ".lan", ".home.arpa")
DEFAULT_USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
DOH_ENDPOINTS = (
    "https://1.1.1.1/dns-query",
    "https://dns.alidns.com/resolve",
    "https://doh.pub/dns-query",
)
DIRECT_DOH_ENDPOINTS = (
    "https://dns.alidns.com/resolve",
    "https://doh.pub/dns-query",
    "https://1.1.1.1/dns-query",
)
DECOMPRESS_CHUNK_CAP = 256 * 1024
PROXY_PROBE_CONNECT_CAP = 2.5
_ROUTE_CACHE_TTL = 300.0
_ROUTE_CACHE_MAX = 256
_ROUTE_CACHE_LOCK = threading.Lock()
_ROUTE_CACHE = {}
_SSL_CONTEXT_LOCK = threading.Lock()
_SSL_CONTEXT_CACHE = {"key": None, "ctx": None}


def _cached_ssl_context():
    key = (os.environ.get("SSL_CERT_FILE"), os.environ.get("SSL_CERT_DIR"))
    with _SSL_CONTEXT_LOCK:
        if _SSL_CONTEXT_CACHE["ctx"] is not None and _SSL_CONTEXT_CACHE["key"] == key:
            return _SSL_CONTEXT_CACHE["ctx"]
    ctx = httpx.create_ssl_context()
    with _SSL_CONTEXT_LOCK:
        _SSL_CONTEXT_CACHE["key"] = key
        _SSL_CONTEXT_CACHE["ctx"] = ctx
    return ctx
_PROXY_FALLBACK_ERRORS = (
    httpx.ConnectError,
    httpx.ConnectTimeout,
    httpx.ReadError,
    httpx.RemoteProtocolError,
    ssl.SSLError,
)

try:
    import brotli as _brotli
except ImportError:
    try:
        import brotlicffi as _brotli
    except ImportError:
        _brotli = None


def _is_public_ip(raw):
    try:
        ip = ipaddress.ip_address(raw)
    except ValueError:
        return False
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
        ip = ip.ipv4_mapped
    if ip in BLOCKED_METADATA_IPS:
        return False
    if isinstance(ip, ipaddress.IPv4Address) and (ip in CGNAT_NET or ip in LINK_LOCAL_V4):
        return False
    return (
        ip.is_global
        and not ip.is_multicast
        and not ip.is_private
        and not ip.is_loopback
        and not ip.is_link_local
        and not ip.is_reserved
        and ip not in SYNTHETIC_NET
    )


def _is_allowed_private_ip(raw):
    """True for RFC1918 LAN, Tailscale 100.64/10, and IPv6 ULA — strictly excluding cloud metadata & link-local."""
    try:
        ip = ipaddress.ip_address(raw)
    except ValueError:
        return False
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
        ip = ip.ipv4_mapped
    if ip in BLOCKED_METADATA_IPS:
        return False
    if isinstance(ip, ipaddress.IPv4Address):
        if ip in LINK_LOCAL_V4 or ip.is_loopback or ip.is_multicast:
            return False
        if any(ip in net for net in RFC1918_NETS) or ip in CGNAT_NET:
            return True
        return False
    return (ip in ULA_V6_NET) and not ip.is_loopback and not ip.is_link_local and not ip.is_multicast


def _is_metadata_or_forbidden_ip(raw):
    try:
        ip = ipaddress.ip_address(raw)
    except ValueError:
        return False
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
        ip = ip.ipv4_mapped
    if ip in BLOCKED_METADATA_IPS:
        return True
    if isinstance(ip, ipaddress.IPv4Address) and ip in LINK_LOCAL_V4:
        return True
    return False


def _default_user_agent():
    return (os.environ.get("GEMINI_OFFICE_USER_AGENT") or "").strip() or DEFAULT_USER_AGENT


def _is_loopback_host(hostname):
    host = (hostname or "").strip().strip("[]").rstrip(".").lower()
    if host in ALLOWED_LOOPBACK_HOSTS:
        return True
    return host.endswith(".localhost") and len(host) > len(".localhost") and not host.startswith(".")


def _has_http_proxy():
    try:
        proxies = urllib.request.getproxies()
    except Exception:
        return False
    return bool(proxies.get("http") or proxies.get("https"))


def _proxy_signature():
    try:
        proxies = urllib.request.getproxies()
    except Exception:
        return ()
    return tuple(sorted(
        (k.lower(), str(v).strip())
        for k, v in proxies.items()
        if k.lower() in ("http", "https", "all", "no") and str(v).strip()
    ))


def clear_route_cache():
    with _ROUTE_CACHE_LOCK:
        _ROUTE_CACHE.clear()


def _get_cached_route(proxy_sig, host):
    if not proxy_sig:
        return None
    now = time.monotonic()
    with _ROUTE_CACHE_LOCK:
        for scope in (host, "*"):
            entry = _ROUTE_CACHE.get((proxy_sig, scope))
            if entry is None:
                continue
            mode, expires_at = entry
            if now < expires_at:
                return mode
            _ROUTE_CACHE.pop((proxy_sig, scope), None)
    return None


def _set_cached_route(proxy_sig, host, mode, *, clear_wildcard=False):
    if not proxy_sig or mode not in ("proxy", "direct"):
        return
    now = time.monotonic()
    expires_at = now + _ROUTE_CACHE_TTL
    with _ROUTE_CACHE_LOCK:
        if len(_ROUTE_CACHE) >= _ROUTE_CACHE_MAX:
            expired = [k for k, (_, exp) in _ROUTE_CACHE.items() if exp <= now]
            for k in expired:
                _ROUTE_CACHE.pop(k, None)
            if len(_ROUTE_CACHE) >= _ROUTE_CACHE_MAX:
                _ROUTE_CACHE.clear()
        _ROUTE_CACHE[(proxy_sig, host)] = (mode, expires_at)
        if mode == "proxy":
            _ROUTE_CACHE[(proxy_sig, "*")] = ("proxy", expires_at)
        elif clear_wildcard:
            _ROUTE_CACHE.pop((proxy_sig, "*"), None)


def _check_public_host(hostname, *, allow_lan=False):
    host = (hostname or "").rstrip(".").lower()
    checked(bool(host) and host not in BLOCKED_METADATA_HOSTS, "禁止访问云元数据地址")
    if allow_lan:
        checked(host != "localhost" and not host.endswith(".localhost"), "需要有效主机名或地址")
    else:
        checked(host != "localhost" and not host.endswith(LOCAL_SUFFIXES), "需要公开域名、公开地址或本机 localhost 服务")
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        if not allow_lan:
            checked("." in host, "需要公开域名或本机 localhost 服务")
        return False
    if _is_metadata_or_forbidden_ip(str(ip)):
        checked(False, "该地址属于受限云元数据或链路本地地址，禁止访问")
    if allow_lan:
        checked(_is_public_ip(str(ip)) or _is_allowed_private_ip(str(ip)), "该地址属于受限内网或云元数据地址，禁止访问")
    else:
        checked(_is_public_ip(str(ip)), "该地址属于受限内网或云元数据地址，禁止访问")
    return True


def _resolve_doh(hostname, deadline):
    headers = {"Accept": "application/dns-json"}
    # When an HTTP proxy is configured, query DoH via the proxy first so direct 1.1.1.1 timeouts never starve the deadline.
    if _has_http_proxy():
        modes = ((True, DOH_ENDPOINTS), (False, DIRECT_DOH_ENDPOINTS))
    else:
        modes = ((False, DIRECT_DOH_ENDPOINTS),)
    for trust_env, endpoints in modes:
        for url in endpoints:
            left = deadline - time.monotonic()
            if left <= 0.2:
                break
            req_timeout = httpx.Timeout(
                connect=max(0.2, min(1.8, left)),
                read=max(0.2, min(2.5, left)),
                write=max(0.2, min(2.0, left)),
                pool=max(0.2, min(2.0, left)),
            )
            found = set()
            try:
                with httpx.Client(trust_env=trust_env, timeout=req_timeout) as dns:
                    for qtype, rtype in (("A", 1), ("AAAA", 28)):
                        reply = dns.get(url, params={"name": hostname, "type": qtype}, headers=headers)
                        if reply.status_code != 200:
                            continue
                        answer = reply.json()
                        if answer.get("Status") != 0:
                            continue
                        for entry in answer.get("Answer", []) or []:
                            if entry.get("type") == rtype and entry.get("data"):
                                found.add(entry["data"])
            except Exception:
                continue
            if found:
                return found
    return set()


def _sanitize_response_headers(raw_headers):
    """Return compact, non-sensitive response headers (always stripping Set-Cookie/Authorization/tokens)."""
    if not isinstance(raw_headers, dict):
        return {}
    clean = {}
    for k, v in raw_headers.items():
        lk = str(k).strip().lower()
        if not lk or lk in REDACTED_RESPONSE_HEADERS:
            continue
        if any(tok in lk for tok in _SENSITIVE_HEADER_SUBSTR):
            continue
        clean[lk] = str(v)[:512]
        if len(clean) >= 32:
            break
    return clean


def _load_configured_lan_allowlist():
    """Load optional LAN allowlist entries from env GEMINI_OFFICE_LAN_ALLOWLIST, runtime-policy.json, or state dir."""
    entries = []
    env_raw = os.environ.get("GEMINI_OFFICE_LAN_ALLOWLIST", "")
    if env_raw.strip():
        entries.extend(item.strip() for item in re.split(r"[,;\s]+", env_raw) if item.strip())
    candidates = [
        Path(__file__).resolve().parent.parent / "runtime-policy.json",
        state_directory() / "lan-allowlist.json",
    ]
    for path in candidates:
        try:
            if not path.is_file():
                continue
            data = json.loads(path.read_text(encoding="utf-8-sig"))
            if isinstance(data, dict) and isinstance(data.get("lan_allowlist"), list):
                entries.extend(str(x).strip() for x in data["lan_allowlist"] if isinstance(x, str) and x.strip())
            elif isinstance(data, list):
                entries.extend(str(x).strip() for x in data if isinstance(x, str) and x.strip())
        except (OSError, ValueError):
            continue
    return entries


def _normalize_lan_allowlist(raw_arg=None):
    """Merge configured and per-call lan_allowlist entries, rejecting wildcards and metadata ranges."""
    merged = list(_load_configured_lan_allowlist())
    if raw_arg is not None:
        if isinstance(raw_arg, str):
            raw_list = [raw_arg]
        else:
            checked(isinstance(raw_arg, list) and len(raw_arg) <= 64, "lan_allowlist 需要不超过 64 项的字符串数组")
            raw_list = raw_arg
        # Per-call lan_allowlist only unlocks private LAN in non-readonly modes (configured allowlist always works).
        if workstation_mode() != "readonly":
            for item in raw_list:
                checked(isinstance(item, str) and 1 <= len(item.strip()) <= 128, "lan_allowlist 每项需要 1–128 字符")
                merged.append(item.strip())
    validated = []
    for entry in merged:
        val = entry.strip().lower()
        if not val or val in ("*", "*.*", "0.0.0.0/0", "::/0"):
            continue
        validated.append(val)
    return tuple(dict.fromkeys(validated))


def _entry_matches_host_or_ip(entry, host, port, addresses):
    """Check whether a single lan_allowlist rule matches (host, port, resolved addresses)."""
    rule = entry.strip().lower()
    rule_port = None
    # Handle [ipv6]:port or host:port (avoid confusing CIDR or bare IPv6)
    if rule.startswith("["):
        m = re.fullmatch(r"\[([^\]]+)\](?::(\d{1,5}))?", rule)
        if not m:
            return False
        rule_host = m.group(1)
        rule_port = int(m.group(2)) if m.group(2) else None
    elif "/" not in rule and rule.count(":") == 1:
        r_h, r_p = rule.rsplit(":", 1)
        if r_p.isdigit():
            rule_host, rule_port = r_h, int(r_p)
        else:
            return False
    else:
        rule_host = rule

    if rule_port is not None and rule_port != port:
        return False

    # Try CIDR / exact IP matching
    if "/" in rule_host:
        try:
            net = ipaddress.ip_network(rule_host, strict=False)
            if net.prefixlen == 0:
                return False
            for addr in addresses:
                ip = ipaddress.ip_address(addr)
                if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
                    ip = ip.ipv4_mapped
                if _is_metadata_or_forbidden_ip(str(ip)):
                    return False
                if ip.version == net.version and ip in net:
                    return True
            return False
        except ValueError:
            return False

    try:
        rule_ip = ipaddress.ip_address(rule_host)
        if _is_metadata_or_forbidden_ip(str(rule_ip)):
            return False
        for addr in addresses:
            ip = ipaddress.ip_address(addr)
            if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
                ip = ip.ipv4_mapped
            if ip == rule_ip:
                return True
        return False
    except ValueError:
        pass

    # Wildcard suffix (*.lan / *.local) or exact hostname
    norm_host = (host or "").strip().strip("[]").rstrip(".").lower()
    if rule_host.startswith("*.") and len(rule_host) > 2:
        suffix = rule_host[1:]  # ".local"
        return norm_host.endswith(suffix) and len(norm_host) > len(suffix)
    return norm_host == rule_host.rstrip(".")


def _host_allowed_by_lan_allowlist(host, port, allowlist):
    if not allowlist:
        return False
    norm_host = (host or "").strip().strip("[]").rstrip(".").lower()
    addrs = []
    try:
        ip = ipaddress.ip_address(norm_host)
        if _is_metadata_or_forbidden_ip(str(ip)):
            return False
        addrs = [str(ip)]
    except ValueError:
        pass
    return any(_entry_matches_host_or_ip(rule, norm_host, port, addrs) for rule in allowlist)


def _addresses_allowed_by_lan_allowlist(host, port, addresses, allowlist):
    if not allowlist:
        return False
    if any(_is_metadata_or_forbidden_ip(a) for a in addresses):
        return False
    return all(
        _is_public_ip(a)
        or (_is_allowed_private_ip(a) and any(_entry_matches_host_or_ip(rule, host, port, [a]) for rule in allowlist))
        for a in addresses
    )


def _resolve_endpoint_ex(url, deadline, *, allow_local=True, allow_lan=False, lan_allowlist=()):
    parsed = urlsplit(url)
    checked(
        parsed.scheme in ("http", "https") and parsed.hostname and not parsed.username and not parsed.password,
        "仅支持无凭据的 HTTP(S) 地址",
    )
    port = parsed.port or (443 if parsed.scheme == "https" else 80)
    host = (parsed.hostname or "").strip().strip("[]").rstrip(".").lower()

    if _is_loopback_host(host):
        checked(allow_local, "禁止公网地址重定向到本机回环地址")
        checked(port not in BLOCKED_LOCAL_PORTS, f"禁止访问受保护的本机端口 :{port}")
        address = "::1" if host == "::1" else "127.0.0.1"
        authority = ("[" + address + "]" if ":" in address else address) + ":" + str(port)
        pinned = urlunsplit((parsed.scheme, authority, parsed.path or "/", parsed.query, ""))
        return parsed, pinned, True, False

    allow_lan_effective = bool(allow_lan) or _host_allowed_by_lan_allowlist(host, port, lan_allowlist)
    is_literal = _check_public_host(parsed.hostname, allow_lan=allow_lan_effective)
    used_doh = False
    is_lan_name = allow_lan_effective and (host.endswith(LOCAL_SUFFIXES) or "." not in host)
    if is_literal:
        addresses = {parsed.hostname}
    else:
        try:
            addresses = {i[4][0] for i in socket.getaddrinfo(parsed.hostname, port, type=socket.SOCK_STREAM)}
        except socket.gaierror:
            addresses = set()
        # Some Windows TUN/proxy setups return RFC 2544 synthetic addresses (198.18.0.0/15)
        # for every public domain. Resolve publicly via DoH before pinning (skip for local/LAN names).
        if not is_lan_name and (
            (addresses and all(ipaddress.ip_address(a) in SYNTHETIC_NET for a in addresses))
            or (not addresses and _has_http_proxy())
        ):
            used_doh = True
            addresses = _resolve_doh(parsed.hostname, deadline)
            checked(bool(addresses), "公开 DNS 无法核实此域名")
    checked(bool(addresses), "该地址无法解析")
    checked(not any(_is_metadata_or_forbidden_ip(a) for a in addresses), "该地址解析到了受限云元数据地址，禁止访问")
    if allow_lan:
        checked(all(_is_public_ip(a) or _is_allowed_private_ip(a) for a in addresses), "该地址解析到了受限地址，禁止访问")
        is_private_target = any(_is_allowed_private_ip(a) for a in addresses)
    elif lan_allowlist and _addresses_allowed_by_lan_allowlist(host, port, addresses, lan_allowlist):
        is_private_target = any(_is_allowed_private_ip(a) for a in addresses)
    else:
        checked(all(_is_public_ip(a) for a in addresses), "该地址没有解析到公开网站")
        is_private_target = False
    address = sorted(addresses, key=lambda a: (":" in a, a))[0]
    authority = ("[" + address + "]" if ":" in address else address) + ":" + str(port)
    pinned = urlunsplit((parsed.scheme, authority, parsed.path or "/", parsed.query, ""))
    # Treat LAN/Tailscale private targets as direct-only (bypass internet HTTP proxy).
    return parsed, pinned, is_private_target, used_doh


def _resolve_endpoint(url, deadline, *, allow_local=True, allow_lan=False, lan_allowlist=()):
    parsed, pinned, is_local, _ = _resolve_endpoint_ex(
        url, deadline, allow_local=allow_local, allow_lan=allow_lan, lan_allowlist=lan_allowlist,
    )
    return parsed, pinned, is_local


def endpoint(url, deadline, *, allow_local=True, allow_lan=False, lan_allowlist=()):
    parsed, pinned, _ = _resolve_endpoint(
        url, deadline, allow_local=allow_local, allow_lan=allow_lan, lan_allowlist=lan_allowlist,
    )
    return parsed, pinned


def _decompress_zlib(chunks, wbits, max_bytes, deadline):
    dec = zlib.decompressobj(wbits)
    out = bytearray()
    wire = 0
    for chunk in chunks:
        if deadline is not None:
            checked(time.monotonic() <= deadline, "网页响应超时")
        wire += len(chunk)
        checked(wire <= max_bytes, "网页响应超过 5 MB")
        data = chunk
        while data:
            remaining = max_bytes - len(out)
            piece = dec.decompress(data, remaining + 1)
            out.extend(piece)
            checked(len(out) <= max_bytes, "网页解压后超过 5 MB")
            data = dec.unconsumed_tail
    while True:
        remaining = max_bytes - len(out)
        piece = dec.flush(remaining + 1)
        if not piece:
            break
        out.extend(piece)
        checked(len(out) <= max_bytes, "网页解压后超过 5 MB")
    return bytes(out)


def _brotli_process_bounded(dec, chunk, max_bytes, current_len, error_msg):
    """Yield bounded decompressed slices from a Brotli decompressor so zip bombs cannot OOM."""
    total = current_len
    for pos in range(0, len(chunk), 4096):
        sub = chunk[pos : pos + 4096]
        remaining = max_bytes - total
        checked(remaining >= 0, error_msg)
        step_limit = min(DECOMPRESS_CHUNK_CAP, remaining + 1)
        try:
            piece = dec.process(sub, output_buffer_limit=step_limit)
        except TypeError:
            piece = dec.process(sub)
        while True:
            if piece:
                total += len(piece)
                checked(total <= max_bytes, error_msg)
                yield piece
            if not hasattr(dec, "can_accept_more_data") or dec.can_accept_more_data():
                break
            remaining = max_bytes - total
            checked(remaining >= 0, error_msg)
            step_limit = min(DECOMPRESS_CHUNK_CAP, remaining + 1)
            piece = dec.process(b"", output_buffer_limit=step_limit)


def _decompress_single(chunks, coding, max_bytes, deadline):
    if coding in ("", "identity"):
        out = bytearray()
        for chunk in chunks:
            if deadline is not None:
                checked(time.monotonic() <= deadline, "网页响应超时")
            checked(len(out) + len(chunk) <= max_bytes, "网页响应超过 5 MB")
            out.extend(chunk)
        return bytes(out)
    if coding in ("gzip", "x-gzip"):
        return _decompress_zlib(chunks, 16 + zlib.MAX_WBITS, max_bytes, deadline)
    if coding == "deflate":
        raw_chunks = []
        wire = 0
        for chunk in chunks:
            if deadline is not None:
                checked(time.monotonic() <= deadline, "网页响应超时")
            wire += len(chunk)
            checked(wire <= max_bytes, "网页响应超过 5 MB")
            raw_chunks.append(chunk)
        try:
            return _decompress_zlib(raw_chunks, zlib.MAX_WBITS, max_bytes, deadline)
        except zlib.error:
            return _decompress_zlib(raw_chunks, -zlib.MAX_WBITS, max_bytes, deadline)
    if coding == "br":
        checked(_brotli is not None, "当前环境不支持 Brotli 压缩响应")
        dec = _brotli.Decompressor()
        out = bytearray()
        wire = 0
        for chunk in chunks:
            if deadline is not None:
                checked(time.monotonic() <= deadline, "网页响应超时")
            wire += len(chunk)
            checked(wire <= max_bytes, "网页响应超过 5 MB")
            for piece in _brotli_process_bounded(dec, chunk, max_bytes, len(out), "网页解压后超过 5 MB"):
                out.extend(piece)
        return bytes(out)
    raise ValueError("不支持的网页压缩编码：" + coding)


def decompress_bounded(source, content_encoding="identity", max_bytes=MAX_BYTES, deadline=None):
    codings = [c.strip().lower() for c in (content_encoding or "identity").split(",") if c.strip()]
    if not codings:
        codings = ["identity"]
    checked(len(codings) <= 2, "网页压缩层数过多")
    if isinstance(source, (bytes, bytearray, memoryview)):
        chunks = [bytes(source)]
    else:
        chunks = source
    # Content-Encoding lists encodings in the order they were applied; decode in reverse.
    data = None
    for index, coding in enumerate(reversed(codings)):
        current = chunks if index == 0 else [data]
        data = _decompress_single(current, coding, max_bytes, deadline)
    return data if data is not None else b""


def _sanitize_headers(raw_headers):
    if raw_headers is None:
        return {}
    checked(isinstance(raw_headers, dict) and len(raw_headers) <= 32, "headers 需要不超过 32 项的键值对对象")
    clean = {}
    for k, v in raw_headers.items():
        checked(isinstance(k, str) and isinstance(v, str) and k.strip(), "headers 的键值必须为非空字符串")
        checked(not any(c in k or c in v for c in ("\r", "\n", "\0")), "headers 不能包含换行或控制字符")
        if k.strip().lower() == "host":
            continue
        clean[k.strip()] = v
    return clean


def _prepare_multipart(method, raw_multipart, custom_headers, desktop=None):
    """Build an RFC 7578 multipart/form-data payload from fields and/or safe local files."""
    checked(method in ("POST", "PUT", "PATCH"), "multipart 仅支持 POST、PUT 或 PATCH 请求")
    if isinstance(raw_multipart, dict):
        items = [{"name": k, **(v if isinstance(v, dict) else {"value": str(v)})} for k, v in raw_multipart.items()]
    else:
        checked(isinstance(raw_multipart, list) and 1 <= len(raw_multipart) <= 32, "multipart 需要 1–32 项字段数组或键值对象")
        items = raw_multipart
    boundary = "----GeminiOfficeForm" + uuid.uuid4().hex
    buf = bytearray()
    root = current_root.get()
    for part in items:
        checked(isinstance(part, dict), "multipart 每项需要对象格式")
        name = part.get("name")
        checked(isinstance(name, str) and 1 <= len(name.strip()) <= 128 and not any(c in name for c in ("\r", "\n", '"', "\0")),
                "multipart 字段 name 无效")
        name = name.strip()
        if "path" in part and part["path"] is not None:
            raw_p = part["path"]
            checked(isinstance(raw_p, str) and raw_p.strip(), "multipart 文件路径无效")
            target = working_path(root, raw_p, desktop) if root is not None else authorized_unbound_path(raw_p, desktop=desktop)
            ordinary_path(target)
            checked(not is_credential_path(target), "禁止上传受保护的高敏凭据文件")
            checked(target.is_file(), f"multipart 上传文件不存在：{target}")
            file_bytes = target.read_bytes()
            filename = str(part.get("filename") or target.name)
            filename = filename.replace("\r", "").replace("\n", "").replace('"', "_")[:200]
            ctype = str(part.get("content_type") or mimetypes.guess_type(filename)[0] or "application/octet-stream")
            checked(not any(c in ctype for c in ("\r", "\n", "\0")), "multipart content_type 无效")
            head = (
                f"--{boundary}\r\n"
                f'Content-Disposition: form-data; name="{name}"; filename="{filename}"\r\n'
                f"Content-Type: {ctype}\r\n\r\n"
            ).encode("utf-8")
            buf.extend(head)
            buf.extend(file_bytes)
            buf.extend(b"\r\n")
        elif "filename" in part and ("content" in part or "value" in part):
            filename = str(part["filename"]).replace("\r", "").replace("\n", "").replace('"', "_")[:200]
            val = part.get("content") if "content" in part else part.get("value", "")
            raw_val = val.encode("utf-8") if isinstance(val, str) else json.dumps(val, ensure_ascii=False).encode("utf-8")
            ctype = str(part.get("content_type") or mimetypes.guess_type(filename)[0] or "text/plain; charset=utf-8")
            checked(not any(c in ctype for c in ("\r", "\n", "\0")), "multipart content_type 无效")
            head = (
                f"--{boundary}\r\n"
                f'Content-Disposition: form-data; name="{name}"; filename="{filename}"\r\n'
                f"Content-Type: {ctype}\r\n\r\n"
            ).encode("utf-8")
            buf.extend(head)
            buf.extend(raw_val)
            buf.extend(b"\r\n")
        else:
            val = part.get("value", "")
            raw_val = val.encode("utf-8") if isinstance(val, str) else json.dumps(val, ensure_ascii=False).encode("utf-8")
            head = f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n'.encode("utf-8")
            buf.extend(head)
            buf.extend(raw_val)
            buf.extend(b"\r\n")
        checked(len(buf) <= MAX_MULTIPART_BODY_BYTES, "multipart 请求体超过 16 MiB 上限")
    buf.extend(f"--{boundary}--\r\n".encode("utf-8"))
    checked(len(buf) <= MAX_MULTIPART_BODY_BYTES, "multipart 请求体超过 16 MiB 上限")
    for existing_k in [k for k in custom_headers if k.lower() == "content-type"]:
        del custom_headers[existing_k]
    custom_headers["Content-Type"] = f"multipart/form-data; boundary={boundary}"
    return bytes(buf)


def _html_to_markdown(body, base_url):
    """Lightweight zero-dependency HTML-to-Markdown converter using BeautifulSoup."""
    from bs4 import NavigableString, Tag

    lines = []

    def inline_text(node):
        if isinstance(node, NavigableString):
            return re.sub(r"\s+", " ", str(node))
        if not isinstance(node, Tag):
            return ""
        name = (node.name or "").lower()
        if name == "br":
            return "\n"
        if name == "code" and (not node.parent or node.parent.name != "pre"):
            return f"`{node.get_text()}`"
        if name == "a":
            label = "".join(inline_text(c) for c in node.children).strip()
            href = node.get("href", "").strip()
            if href:
                full = urljoin(base_url, href)
                if urlsplit(full).scheme in ("http", "https"):
                    return f"[{label or full}]({full})"
            return label
        if name in ("strong", "b"):
            inner = "".join(inline_text(c) for c in node.children).strip()
            return f"**{inner}**" if inner else ""
        if name in ("em", "i"):
            inner = "".join(inline_text(c) for c in node.children).strip()
            return f"*{inner}*" if inner else ""
        return "".join(inline_text(c) for c in node.children)

    def render_block(node):
        if isinstance(node, NavigableString):
            t = re.sub(r"\s+", " ", str(node)).strip()
            if t:
                lines.append(t)
            return
        if not isinstance(node, Tag):
            return
        name = (node.name or "").lower()
        if name in ("h1", "h2", "h3", "h4", "h5", "h6"):
            lvl = int(name[1])
            txt = inline_text(node).strip()
            if txt:
                lines.append(f"{'#' * lvl} {txt}")
                lines.append("")
            return
        if name == "pre":
            code_txt = node.get_text().rstrip("\n")
            lines.append("```")
            lines.append(code_txt)
            lines.append("```")
            lines.append("")
            return
        if name in ("ul", "ol"):
            for idx, li in enumerate(node.find_all("li", recursive=False), 1):
                prefix = f"{idx}. " if name == "ol" else "- "
                txt = inline_text(li).strip()
                if txt:
                    lines.append(prefix + txt)
            lines.append("")
            return
        if name == "table":
            rows = node.find_all("tr")
            for r_idx, tr in enumerate(rows[:60]):
                cells = [inline_text(td).strip().replace("|", "\\|") for td in tr.find_all(["th", "td"], recursive=False)]
                if not cells:
                    continue
                lines.append("| " + " | ".join(cells) + " |")
                if r_idx == 0:
                    lines.append("| " + " | ".join("---" for _ in cells) + " |")
            lines.append("")
            return
        if name in ("p", "blockquote"):
            txt = inline_text(node).strip()
            if txt:
                lines.append(("> " + txt) if name == "blockquote" else txt)
                lines.append("")
            return
        if name in ("section", "article", "main", "div", "body", "header"):
            has_block_child = any(
                isinstance(c, Tag) and (c.name or "").lower() in ("h1", "h2", "h3", "h4", "h5", "h6", "p", "ul", "ol", "pre", "table", "div", "section", "article", "blockquote")
                for c in node.children
            )
            if has_block_child:
                for child in node.children:
                    render_block(child)
            else:
                txt = inline_text(node).strip()
                if txt:
                    lines.append(txt)
                    lines.append("")
            return
        txt = inline_text(node).strip()
        if txt:
            lines.append(txt)

    render_block(body)
    text = "\n".join(lines)
    return re.sub(r"\n{3,}", "\n\n", text).strip()


def _prepare_body(method, raw_body, custom_headers):
    if raw_body is None:
        return None
    checked(method in BODY_METHODS, f"body 仅支持与 {'/'.join(BODY_METHODS)} 请求同传")
    has_ct = any(k.lower() == "content-type" for k in custom_headers)
    if isinstance(raw_body, (dict, list, int, float, bool)):
        encoded = json.dumps(raw_body, ensure_ascii=False).encode("utf-8")
        if not has_ct:
            custom_headers["Content-Type"] = "application/json; charset=utf-8"
    elif isinstance(raw_body, str):
        encoded = raw_body.encode("utf-8")
        if not has_ct:
            custom_headers["Content-Type"] = "text/plain; charset=utf-8"
    else:
        raise ValueError("body 需要 JSON 对象/数组或字符串")
    checked(len(encoded) <= MAX_REQUEST_BODY_BYTES, "请求体超过 2 MiB 上限")
    return encoded


def _resolve_save_target(raw_save_path, overwrite, desktop):
    checked(workstation_mode() != "readonly", "当前电脑权限为只读，无法下载保存文件")
    checked(not (Path(__file__).resolve().parents[1] / "desktop-stop.txt").exists(), "桌面操作已急停")
    root = current_root.get()
    if root is not None:
        target = working_path(root, raw_save_path, desktop)
    else:
        target = authorized_unbound_path(raw_save_path, desktop=desktop)
    checked(not target.is_dir(), f"save_path 指向了目录而非文件：{target}")
    if target.exists():
        checked(overwrite, f"目标文件已存在，明确覆盖时请传 overwrite:true：{target}")
    return target


def _is_text_mime(mime):
    return (
        mime.startswith("text/")
        or mime in ("application/json", "application/xml", "application/xhtml+xml", "application/javascript", "application/ld+json")
        or mime.endswith(("+json", "+xml"))
    )


def _image_extension(header, size):
    if header.startswith(b"RIFF") and header[8:12] == b"WEBP":
        return ".webp"
    if header.startswith(b"BM") and len(header) >= 14 and 26 <= int.from_bytes(header[10:14], "little") < size:
        return ".bmp"
    for prefix, ext in ((b"\x89PNG\r\n\x1a\n", ".png"), (b"\xff\xd8\xff", ".jpg"), (b"GIF87a", ".gif"),
                        (b"GIF89a", ".gif"), (b"II*\0", ".tiff"), (b"MM\0*", ".tiff")):
        if header.startswith(prefix):
            return ext
    return None


def _office_zip_extension(body):
    from io import BytesIO
    from zipfile import BadZipFile, ZipFile, ZIP_STORED, ZIP_DEFLATED
    from lxml import etree

    # Do not build an unbounded in-memory index from a central directory of tiny entries.
    tail = body.rfind(b"PK\x05\x06", max(0, len(body) - 65557))
    if tail < 0 or tail + 22 > len(body):
        return None
    if int.from_bytes(body[tail+10:tail+12], "little") > 2048 or int.from_bytes(body[tail+12:tail+16], "little") > 256 * 1024:
        return ".zip"
    try:
        with ZipFile(BytesIO(body)) as archive:
            members = archive.infolist()
            if len(members) > 2048:
                return ".zip"
            names = {m.filename for m in members}
            if len(names) != len(members):
                return ".zip"
            # Ordinary archives need no member reads.
            if not ({"[Content_Types].xml", "_rels/.rels"} <= names or {"mimetype", "content.xml", "META-INF/manifest.xml"} <= names):
                return ".zip"
            for member in members:
                name = member.filename.casefold()
                parts = name.split("/")
                if (member.flag_bits & 1 or member.compress_type not in {ZIP_STORED, ZIP_DEFLATED}
                        or any(p in {"..", "scripts", "basic", "activex", "embeddings", "customui"} for p in parts)
                        or "\\" in name or ":" in name or name.startswith("/")):
                    return ".zip"
                if member.is_dir() or name == "mimetype" or name.endswith((".xml", ".rels")):
                    continue
                suffix = Path(name).suffix
                printer = re.fullmatch(r"(ppt|xl|word)/printersettings/printersettings\d+\.bin", name)
                if not printer and suffix not in {".png", ".jpg", ".jpeg", ".gif", ".bmp", ".tif", ".tiff", ".webp"}:
                    return ".zip"
                with archive.open(member) as stream:
                    header = stream.read(16)
                if printer:
                    if header.startswith(b"MZ"):
                        return ".zip"
                elif _image_extension(header, member.file_size) != {".jpeg": ".jpg", ".tif": ".tiff"}.get(suffix, suffix):
                    return ".zip"

            xml_members = [m for m in members if m.filename.lower().endswith((".xml", ".rels"))]
            if sum(m.file_size for m in xml_members) > MAX_OFFICE_PACKAGE_XML:
                return ".zip"
            roots = {}
            parser = etree.XMLParser(resolve_entities=False, load_dtd=False, no_network=True)
            active_tags = {"scripts", "script", "event-listener", "oleobject", "object", "control", "attachedtemplate", "externalreference"}
            for member in xml_members:
                with archive.open(member) as stream:
                    root = etree.fromstring(stream.read(member.file_size + 1), parser)
                if root.getroottree().docinfo.doctype:
                    return ".zip"
                for element in root.iter():
                    if isinstance(element.tag, str) and (etree.QName(element).localname.casefold() in active_tags or
                                                         element.get("TargetMode", "").lower() == "external"):
                        return ".zip"
                roots[member.filename] = root
            if "mimetype" in names:
                marker = archive.getinfo("mimetype")
                if marker.compress_type != ZIP_STORED or not 0 < marker.file_size == marker.compress_size <= 96:
                    return ".zip"
                ext = BINARY_TYPES.get(archive.read(marker).decode("ascii", "replace"))
                odf = "{urn:oasis:names:tc:opendocument:xmlns:office:1.0}"
                family = {".odt": "text", ".ods": "spreadsheet", ".odp": "presentation"}.get(ext)
                manifest = "{urn:oasis:names:tc:opendocument:xmlns:manifest:1.0}"
                content = roots.get("content.xml")
                catalog = roots.get("META-INF/manifest.xml")
                if (family and content is not None and catalog is not None and catalog.tag == manifest + "manifest"
                        and content.tag == odf + "document-content" and content.find(odf + "body/" + odf + family) is not None
                        and any(item.get(manifest + "full-path") == "/" and
                                item.get(manifest + "media-type") == "application/vnd.oasis.opendocument." + family
                                for item in catalog.iterfind(manifest + "file-entry"))):
                    return ext
                return ".zip"
            types = roots["[Content_Types].xml"]
            relationships = roots["_rels/.rels"]
            rel = "{http://schemas.openxmlformats.org/package/2006/relationships}"
            if relationships.tag != rel + "Relationships":
                return ".zip"
            ct = "{http://schemas.openxmlformats.org/package/2006/content-types}"
            for part, family, tag, ext in (("xl/workbook.xml", "spreadsheetml", "workbook", ".xlsx"),
                                          ("word/document.xml", "wordprocessingml", "document", ".docx"),
                                          ("ppt/presentation.xml", "presentationml", "presentation", ".pptx")):
                root = roots.get(part)
                if root is None or root.tag != f"{{http://schemas.openxmlformats.org/{family}/2006/main}}{tag}":
                    continue
                expected = f"application/vnd.openxmlformats-officedocument.{family}." + {
                    ".xlsx": "sheet", ".docx": "document", ".pptx": "presentation"}[ext] + ".main+xml"
                if not any(item.get("Type") == "http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument"
                           and item.get("Target", "").lstrip("/") == part
                           for item in relationships.iterfind(rel + "Relationship")):
                    continue
                if types.tag == ct + "Types" and any(item.get("PartName") == "/" + part and item.get("ContentType") == expected
                                                    for item in types.iterfind(ct + "Override")):
                    return ext
            return ".zip"
    except etree.XMLSyntaxError:
        return ".zip"
    except (BadZipFile, ValueError, RuntimeError, OSError, EOFError, KeyError, zlib.error):
        return None


def _generic_binary_extension(body):
    if body.startswith((b"PK\x03\x04", b"PK\x05\x06")):
        return _office_zip_extension(body)
    image_ext = _image_extension(body[:16], len(body))
    if image_ext:
        return image_ext
    for prefix, ext in ((b"%PDF-", ".pdf"),
                        (b"7z\xbc\xaf\x27\x1c", ".7z"), (b"Rar!\x1a\x07", ".rar"), (b"\x1f\x8b", ".gz")):
        if body.startswith(prefix):
            return ext
    return None


def _stage_binary(body, ext, mime, status, url, method):
    from artifact_io import check_write
    from worker import _maybe_prune_old_spills
    check_write()
    directory = state_directory().resolve() / ".spills"
    checked(directory.resolve() == directory, "二进制暂存目录不可重定向")
    directory.mkdir(parents=True, exist_ok=True)
    target = directory / ("fetch_" + uuid.uuid4().hex + ext)
    tmp = target.with_suffix(".part")
    try:
        with tmp.open("xb") as out:
            out.write(body)
        os.replace(tmp, target)
    finally:
        tmp.unlink(missing_ok=True)
    _maybe_prune_old_spills(directory)
    return {"ok": True, "binary_staged": True, "path": str(target), "content_type": mime or "application/octet-stream",
            "bytes": len(body), "sha256": hashlib.sha256(body).hexdigest(), "status": status, "url": url,
            "next": ("如需保存到项目，请在 GET 请求中传入已授权的 save_path，并核对回执 SHA-256。"
                     if method == "GET" else "请从回执路径取用本次响应文件，并核对 SHA-256。")}


def _origin_tuple(parsed):
    scheme = (parsed.scheme or "").lower()
    host = (parsed.hostname or "").strip().strip("[]").rstrip(".").lower()
    port = parsed.port or (443 if scheme == "https" else 80)
    return (scheme, host, port)


def _strip_cross_origin_headers(headers):
    return {k: v for k, v in headers.items() if k.strip().lower() not in SENSITIVE_REDIRECT_HEADERS}


def _atomic_progress(progress_file, snapshot):
    if not progress_file:
        return
    try:
        pf = Path(progress_file)
        pf.parent.mkdir(parents=True, exist_ok=True)
        tmp = pf.with_name(pf.name + f".{os.getpid()}.tmp")
        tmp.write_text(json.dumps(snapshot, ensure_ascii=False), encoding="utf-8")
        os.replace(tmp, pf)
    except OSError:
        pass


def _stream_hop(client, method, target_url, headers, content, extensions, timeout, deadline, *, binary_ok=False, max_bytes=MAX_BYTES, strict_auth=True, allow_error_body=False):
    with client.stream(method, target_url, headers=headers, content=content, extensions=extensions, timeout=timeout) as reply:
        if reply.is_redirect and reply.headers.get("location"):
            return {"redirect": reply.headers["location"], "status": reply.status_code}
        status = reply.status_code
        mime = reply.headers.get("content-type", "").split(";")[0].strip().lower()
        if strict_auth and status in (401, 403):
            return {"auth_required": True, "status": status}
        if method == "HEAD" or status in (204, 205, 304):
            return {
                "status": status,
                "mime": mime,
                "body": b"",
                "encoding": reply.charset_encoding,
                "headers": {k.lower(): v for k, v in reply.headers.items()},
            }
        if not binary_ok:
            if ((status in (401, 403) and not strict_auth) or (status >= 400 and allow_error_body)) and not _is_text_mime(mime):
                content_encoding = reply.headers.get("content-encoding", "identity")
                cap = min(max_bytes, 256 * 1024) if allow_error_body else min(max_bytes, 65536)
                body = decompress_bounded(reply.iter_raw(), content_encoding, cap, deadline)
                return {
                    "status": status,
                    "mime": mime,
                    "body": body,
                    "encoding": reply.charset_encoding,
                    "headers": {k.lower(): v for k, v in reply.headers.items()},
                }
            stage_candidate = 200 <= status < 300 and status != 206 and (
                mime in BINARY_TYPES or mime in ("", "application/octet-stream"))
            checked(_is_text_mime(mime) or stage_candidate, "此响应格式需要显式 save_path")
        content_encoding = reply.headers.get("content-encoding", "identity")
        body = decompress_bounded(reply.iter_raw(), content_encoding, max_bytes, deadline)
        return {
            "status": status,
            "mime": mime,
            "body": body,
            "encoding": reply.charset_encoding,
            "headers": {k.lower(): v for k, v in reply.headers.items()},
        }


def _merge_default_headers(defaults, custom):
    merged = dict(defaults)
    lower_map = {k.lower(): k for k in merged}
    for k, v in custom.items():
        existing = lower_map.get(k.lower())
        if existing is not None:
            del merged[existing]
        merged[k] = v
        lower_map[k.lower()] = k
    return merged


def _move_part_to_staging(part_path, staged):
    for attempt in range(6):
        try:
            os.replace(part_path, staged)
            return
        except PermissionError as exc:
            if attempt == 5 or getattr(exc, "winerror", None) not in (5, 32, 33):
                raise
            time.sleep(0.015 * (attempt + 1))
        except OSError as exc:
            if getattr(exc, "errno", None) == errno.EXDEV:
                shutil.move(str(part_path), str(staged))
                return
            raise


def _decode_text_bytes(raw_bytes, encoding):
    if encoding:
        return raw_bytes.decode(encoding, errors="replace")
    try:
        return raw_bytes.decode("utf-8-sig")
    except UnicodeDecodeError:
        try:
            return raw_bytes.decode("gb18030")
        except UnicodeDecodeError:
            return raw_bytes.decode("utf-8", errors="replace")


def _pinned_url_for_address(parsed, address, port=None):
    actual_port = port or parsed.port or (443 if parsed.scheme == "https" else 80)
    authority = ("[" + address + "]" if ":" in address else address) + ":" + str(actual_port)
    return urlunsplit((parsed.scheme, authority, parsed.path or "/", parsed.query, ""))


def _stream_download_hop(
    client, method, target_url, headers, content, extensions, idle_timeout,
    *, part_path, meta_path, url, existing_bytes, max_bytes, strict_auth, progress_file, save_target,
    initial_url=None, connect_timeout=15.0, deadline=None,
):
    if deadline is not None:
        rem_total = deadline - time.monotonic()
        checked(rem_total > 0, "下载超过总超时时间")
        read_to = max(0.1, min(float(idle_timeout), rem_total))
        conn_to = max(0.1, min(float(connect_timeout), rem_total))
        write_to = max(0.2, min(30.0, rem_total))
        pool_to = max(0.2, min(10.0, rem_total))
    else:
        read_to = float(idle_timeout)
        conn_to = float(connect_timeout)
        write_to = 30.0
        pool_to = 10.0
    req_timeout = httpx.Timeout(connect=conn_to, read=read_to, write=write_to, pool=pool_to)
    with client.stream(method, target_url, headers=headers, content=content, extensions=extensions, timeout=req_timeout) as reply:
        if reply.is_redirect and reply.headers.get("location"):
            return {"redirect": reply.headers["location"], "status": reply.status_code}
        status = reply.status_code
        mime = reply.headers.get("content-type", "").split(";")[0].strip().lower()
        if strict_auth and status in (401, 403):
            return {"auth_required": True, "status": status}
        if status == 416 and existing_bytes > 0:
            # Range not satisfiable (possibly already complete or server shrunk file); caller will restart from 0.
            return {"restart_full": True, "status": status}
        if not (200 <= status < 300):
            return {"status": status, "mime": mime, "failed": True}

        resumed = (status == 206 and existing_bytes > 0)
        content_encoding = (reply.headers.get("content-encoding") or "identity").strip().lower()
        checked(content_encoding in ("", "identity", "gzip", "x-gzip", "deflate", "br"), "不支持的下载压缩编码：" + content_encoding)
        if resumed and content_encoding not in ("", "identity"):
            # Compressed HTTP 206 partial responses cannot be safely appended to an uncompressed .part file.
            return {"restart_full": True, "status": status}

        mode = "ab" if resumed else "wb"
        bytes_done = existing_bytes if resumed else 0

        content_length_hdr = reply.headers.get("content-length")
        content_range_hdr = reply.headers.get("content-range", "")
        bytes_total = None
        if resumed and "/" in content_range_hdr:
            tail = content_range_hdr.rsplit("/", 1)[-1].strip()
            if tail.isdigit():
                bytes_total = int(tail)
        elif content_length_hdr and content_length_hdr.strip().isdigit():
            bytes_total = bytes_done + int(content_length_hdr.strip())
        if bytes_total is not None:
            checked(bytes_total <= max_bytes, f"目标文件超过下载上限（{max_bytes} 字节）")

        etag = reply.headers.get("etag") or ""
        last_mod = reply.headers.get("last-modified") or ""

        part_path.parent.mkdir(parents=True, exist_ok=True)
        hasher = hashlib.sha256()
        if resumed:
            with part_path.open("rb") as existing_fh:
                while True:
                    block = existing_fh.read(65536)
                    if not block:
                        break
                    hasher.update(block)

        dec = None
        if content_encoding in ("gzip", "x-gzip"):
            dec = zlib.decompressobj(16 + zlib.MAX_WBITS)
        elif content_encoding == "deflate":
            dec = zlib.decompressobj(zlib.MAX_WBITS)
        elif content_encoding == "br":
            checked(_brotli is not None, "当前环境不支持 Brotli 压缩响应")
            dec = _brotli.Decompressor()

        started = time.monotonic()
        last_report = started
        session_bytes = 0
        raw_deflate_retried = False
        over_limit_msg = f"下载文件超过上限（{max_bytes} 字节）"

        def _write_meta(done_n):
            try:
                meta_path.write_text(json.dumps({
                    "initial_url": initial_url or url,
                    "url": url,
                    "etag": etag,
                    "last_modified": last_mod,
                    "bytes_done": done_n,
                    "bytes_total": bytes_total,
                    "updated_at": int(time.time() * 1000),
                }, ensure_ascii=False), encoding="utf-8")
            except OSError:
                pass

        _write_meta(bytes_done)
        _atomic_progress(progress_file, {
            "phase": "downloading",
            "bytes_done": bytes_done,
            "bytes_total": bytes_total,
            "speed_bps": 0,
            "resumed": resumed,
            "etag": etag,
            "path": str(save_target),
            "updated_at": int(time.time() * 1000),
        })

        with part_path.open(mode) as out:
            def _emit_piece(piece):
                nonlocal bytes_done, session_bytes
                if not piece:
                    return
                bytes_done += len(piece)
                session_bytes += len(piece)
                checked(bytes_done <= max_bytes, over_limit_msg)
                out.write(piece)
                hasher.update(piece)

            # Use iter_raw() (chunk_size=None) so slow trickle chunks yield immediately for deadline enforcement.
            for raw_chunk in reply.iter_raw():
                if deadline is not None:
                    checked(time.monotonic() <= deadline, "下载超过总超时时间")
                if not raw_chunk:
                    continue
                if dec is None:
                    _emit_piece(raw_chunk)
                elif content_encoding == "br":
                    for piece in _brotli_process_bounded(dec, raw_chunk, max_bytes, bytes_done, over_limit_msg):
                        _emit_piece(piece)
                else:
                    data = raw_chunk
                    while data:
                        if deadline is not None:
                            checked(time.monotonic() <= deadline, "下载超过总超时时间")
                        remaining = max_bytes - bytes_done
                        checked(remaining >= 0, over_limit_msg)
                        step_limit = min(DECOMPRESS_CHUNK_CAP, remaining + 1)
                        try:
                            piece = dec.decompress(data, step_limit)
                        except zlib.error:
                            if content_encoding == "deflate" and session_bytes == 0 and not raw_deflate_retried:
                                raw_deflate_retried = True
                                dec = zlib.decompressobj(-zlib.MAX_WBITS)
                                piece = dec.decompress(data, step_limit)
                            else:
                                raise
                        _emit_piece(piece)
                        data = dec.unconsumed_tail
                now = time.monotonic()
                if deadline is not None:
                    checked(now <= deadline, "下载超过总超时时间")
                if now - last_report >= 0.5:
                    elapsed = max(0.001, now - started)
                    _write_meta(bytes_done)
                    _atomic_progress(progress_file, {
                        "phase": "downloading",
                        "bytes_done": bytes_done,
                        "bytes_total": bytes_total,
                        "speed_bps": round(session_bytes / elapsed),
                        "resumed": resumed,
                        "etag": etag,
                        "path": str(save_target),
                        "updated_at": int(time.time() * 1000),
                    })
                    last_report = now
            if dec is not None and content_encoding != "br":
                while True:
                    remaining = max_bytes - bytes_done
                    checked(remaining >= 0, over_limit_msg)
                    step_limit = min(DECOMPRESS_CHUNK_CAP, remaining + 1)
                    tail_piece = dec.flush(step_limit)
                    if not tail_piece:
                        break
                    _emit_piece(tail_piece)
            out.flush()
            os.fsync(out.fileno())

        return {
            "status": status,
            "mime": mime,
            "bytes": bytes_done,
            "sha256": hasher.hexdigest(),
            "resumed": resumed,
            "etag": etag,
        }


def web_fetch(args, desktop=None):
    url = args["url"]
    initial_url = url
    method = str(args.get("method", "GET")).upper()
    checked(method in ALLOWED_METHODS, f"method 仅支持 {', '.join(ALLOWED_METHODS)}")
    offset, limit = args.get("offset", 0), args.get("limit", 6000)
    timeout = args.get("timeout_seconds", 15)
    idle_timeout = args.get("idle_timeout_seconds", DEFAULT_IDLE_TIMEOUT)
    overwrite = args.get("overwrite", False)
    resume = args.get("resume", True)
    progress_file = args.get("progress_file")
    has_save = args.get("save_path") is not None
    max_timeout = 14400 if has_save else 300
    max_idle = 3600 if has_save else 300
    checked(type(timeout) is int and 1 <= timeout <= max_timeout, f"超时需为 1–{max_timeout} 秒")
    checked(type(idle_timeout) is int and 5 <= idle_timeout <= max_idle, f"idle_timeout_seconds 需为 5–{max_idle} 秒")
    checked(type(offset) is int and offset >= 0 and type(limit) is int and 1 <= limit <= 30000, "分页参数无效")
    checked(type(overwrite) is bool and type(resume) is bool, "overwrite 和 resume 需要布尔值")

    custom_headers = _sanitize_headers(args.get("headers"))
    raw_multipart = args.get("multipart")
    if raw_multipart is not None:
        checked(args.get("body") is None, "body 与 multipart 不能同时传")
        body_bytes = _prepare_multipart(method, raw_multipart, custom_headers, desktop=desktop)
    else:
        body_bytes = _prepare_body(method, args.get("body"), custom_headers)

    fmt = args.get("format", "text")
    checked(isinstance(fmt, str) and fmt in ALLOWED_FORMATS, "format 仅支持 text、markdown 或 raw_html")
    lan_allowlist = _normalize_lan_allowlist(args.get("lan_allowlist"))

    save_target = None
    if args.get("save_path") is not None:
        save_target = _resolve_save_target(args["save_path"], overwrite, desktop)

    req_max_bytes = args.get("max_bytes")
    if save_target is not None:
        max_bytes = MAX_DOWNLOAD_BYTES if req_max_bytes is None else req_max_bytes
        checked(type(max_bytes) is int and 1024 <= max_bytes <= MAX_DOWNLOAD_BYTES, "max_bytes 需在 1024 到 2 GiB 之间")
    else:
        max_bytes = MAX_BYTES

    initial_parsed = urlsplit(initial_url)
    initial_origin = _origin_tuple(initial_parsed)
    initial_local = _is_loopback_host(initial_parsed.hostname)
    has_auth_header = any(k.lower() == "authorization" for k in custom_headers)
    links, title = [], ""
    deadline = time.monotonic() + timeout
    accept_encoding = "gzip, deflate, br" if _brotli is not None else "gzip, deflate"
    cur_method = method
    cur_body = body_bytes
    active_headers = dict(custom_headers)
    outcome = None
    prefer_proxy = False

    part_path = None
    meta_path = None
    existing_bytes = 0
    resume_validator = ""
    if save_target is not None:
        url_sig = hashlib.sha256(initial_url.encode("utf-8")).hexdigest()[:8]
        part_path = save_target.with_name(f"{save_target.name}.{url_sig}.part")
        meta_path = save_target.with_name(f"{save_target.name}.{url_sig}.part.meta.json")
        if resume and part_path.is_file() and meta_path.is_file():
            try:
                meta = json.loads(meta_path.read_text(encoding="utf-8"))
                if meta.get("initial_url") == initial_url or meta.get("url") == initial_url:
                    sz = part_path.stat().st_size
                    if 0 < sz <= max_bytes:
                        existing_bytes = sz
                        resume_validator = meta.get("etag") or meta.get("last_modified") or ""
            except (OSError, ValueError):
                existing_bytes = 0
        elif not resume:
            part_path.unlink(missing_ok=True)
            meta_path.unlink(missing_ok=True)

    autonomous = workstation_mode() == "autonomous"
    redirects = 0
    restarts = 0
    while True:
        left = deadline - time.monotonic()
        checked(left > 0, "下载超过总超时时间" if save_target is not None else "网页读取超时")
        resolve_deadline = time.monotonic() + (min(float(idle_timeout), max(0.5, left)) if save_target is not None else max(0.5, left))
        parsed, pinned, is_local, used_doh = _resolve_endpoint_ex(
            url, resolve_deadline, allow_local=initial_local, allow_lan=autonomous, lan_allowlist=lan_allowlist,
        )
        if _origin_tuple(parsed) != initial_origin:
            active_headers = _strip_cross_origin_headers(active_headers)
            has_auth_header = any(k.lower() == "authorization" for k in active_headers)
        left = deadline - time.monotonic()
        checked(left > 0, "下载超过总超时时间" if save_target is not None else "网页读取超时")

        # Fresh client per hop isolates TLS/SNI connections so shared CDN IPs never reuse another host's TLS session.
        headers = _merge_default_headers({
            "Host": parsed.netloc,
            "Accept-Encoding": "identity" if (save_target is not None and existing_bytes > 0) else accept_encoding,
            "User-Agent": _default_user_agent(),
        }, active_headers)
        if save_target is not None and existing_bytes > 0:
            headers["Range"] = f"bytes={existing_bytes}-"
            if resume_validator:
                headers["If-Range"] = resume_validator

        strict_auth = (not autonomous) and (not is_local) and (not has_auth_header) and (save_target is None)
        has_proxy = (not is_local) and _has_http_proxy()
        proxy_sig = _proxy_signature() if has_proxy else ()
        host_key = (parsed.hostname or "").strip().strip("[]").rstrip(".").lower()
        cached_route = _get_cached_route(proxy_sig, host_key) if has_proxy else None

        def _restore_part_on_retry():
            if save_target is not None and part_path is not None and existing_bytes > 0 and part_path.is_file():
                try:
                    if part_path.stat().st_size > existing_bytes:
                        with part_path.open("r+b") as fh:
                            fh.truncate(existing_bytes)
                except OSError:
                    pass

        def _dispatch_direct_single(target_pinned, connect_cap):
            with httpx.Client(trust_env=False, follow_redirects=False, verify=_cached_ssl_context()) as client:
                client.cookies.clear()
                if save_target is not None:
                    c_to = min(15.0, connect_cap) if connect_cap is not None else 15.0
                    return _stream_download_hop(
                        client, cur_method, target_pinned, headers, cur_body,
                        {"sni_hostname": parsed.hostname}, idle_timeout,
                        part_path=part_path, meta_path=meta_path, url=url,
                        existing_bytes=existing_bytes, max_bytes=max_bytes,
                        strict_auth=strict_auth, progress_file=progress_file, save_target=save_target,
                        initial_url=initial_url, connect_timeout=c_to, deadline=deadline,
                    )
                req_left = max(0.2, deadline - time.monotonic())
                if connect_cap is not None:
                    req_timeout = httpx.Timeout(
                        connect=min(connect_cap, max(0.5, req_left * 0.35)),
                        read=req_left,
                        write=min(15.0, req_left),
                        pool=min(5.0, req_left),
                    )
                else:
                    req_timeout = req_left
                return _stream_hop(
                    client, cur_method, target_pinned, headers, cur_body,
                    {"sni_hostname": parsed.hostname}, req_timeout, deadline,
                    binary_ok=False, max_bytes=max_bytes, strict_auth=strict_auth,
                    allow_error_body=is_local,
                )

        def _dispatch_direct(connect_cap):
            if is_local and (host_key == "localhost" or host_key.endswith(".localhost")):
                ipv6_pinned = _pinned_url_for_address(parsed, "::1")
                rem = max(0.3, deadline - time.monotonic())
                first_cap = min(connect_cap if connect_cap is not None else 3.0, max(0.3, rem * 0.45))
                try:
                    return _dispatch_direct_single(pinned, first_cap)
                except (httpx.ConnectError, httpx.ConnectTimeout):
                    if deadline - time.monotonic() <= 0.05:
                        raise
                    _restore_part_on_retry()
                    return _dispatch_direct_single(ipv6_pinned, connect_cap)
            return _dispatch_direct_single(pinned, connect_cap)

        def _dispatch_proxied(reverify=True):
            if reverify:
                re_left = max(0.5, deadline - time.monotonic())
                re_deadline = time.monotonic() + (min(float(idle_timeout), re_left) if save_target is not None else re_left)
                _resolve_endpoint(url, re_deadline, allow_local=False, allow_lan=autonomous, lan_allowlist=lan_allowlist)
            rem = deadline - time.monotonic()
            checked(rem > 0, "下载超过总超时时间" if save_target is not None else "网页读取超时")
            proxy_headers = {k: v for k, v in headers.items() if k.lower() != "host"}
            with httpx.Client(trust_env=True, follow_redirects=False, verify=_cached_ssl_context()) as proxied:
                proxied.cookies.clear()
                if save_target is not None:
                    return _stream_download_hop(
                        proxied, cur_method, url, proxy_headers, cur_body,
                        {}, idle_timeout,
                        part_path=part_path, meta_path=meta_path, url=url,
                        existing_bytes=existing_bytes, max_bytes=max_bytes,
                        strict_auth=strict_auth, progress_file=progress_file, save_target=save_target,
                        initial_url=initial_url, connect_timeout=15.0, deadline=deadline,
                    )
                return _stream_hop(
                    proxied, cur_method, url, proxy_headers, cur_body,
                    {}, rem, deadline,
                    binary_ok=False, max_bytes=max_bytes, strict_auth=strict_auth,
                )

        if has_proxy and (prefer_proxy or used_doh or cached_route == "proxy"):
            try:
                # Public DNS was just verified above; go straight through the configured proxy.
                outcome = _dispatch_proxied(reverify=False)
                _set_cached_route(proxy_sig, host_key, "proxy")
            except (httpx.ProxyError, httpx.ConnectError, httpx.ConnectTimeout):
                _restore_part_on_retry()
                outcome = _dispatch_direct(None)
                prefer_proxy = False
                _set_cached_route(proxy_sig, host_key, "direct", clear_wildcard=True)
        else:
            fallback_errors = _PROXY_FALLBACK_ERRORS
            if has_proxy and save_target is None and cur_method in ("GET", "HEAD"):
                fallback_errors = _PROXY_FALLBACK_ERRORS + (httpx.ReadTimeout,)
            try:
                outcome = _dispatch_direct(PROXY_PROBE_CONNECT_CAP if has_proxy else None)
                if has_proxy:
                    _set_cached_route(proxy_sig, host_key, "direct")
            except fallback_errors:
                if not has_proxy:
                    raise
                prefer_proxy = True
                _restore_part_on_retry()
                outcome = _dispatch_proxied(reverify=True)
                _set_cached_route(proxy_sig, host_key, "proxy")

        if outcome.get("restart_full"):
            restarts += 1
            checked(restarts <= 2, "断点续传重置次数过多，请关闭 resume 重试")
            existing_bytes = 0
            resume_validator = ""
            if part_path:
                part_path.unlink(missing_ok=True)
            if meta_path:
                meta_path.unlink(missing_ok=True)
            continue
        if "redirect" in outcome:
            checked(redirects < 5, "网页重定向次数过多")
            redirects += 1
            if outcome.get("status") in (301, 302, 303) and cur_method not in ("GET", "HEAD"):
                cur_method = "GET"
                cur_body = None
                active_headers = {
                    k: v for k, v in active_headers.items()
                    if k.lower() not in ("content-type", "content-length")
                }
            next_url = urljoin(url, outcome["redirect"])
            if _origin_tuple(urlsplit(next_url)) != _origin_tuple(parsed):
                active_headers = _strip_cross_origin_headers(active_headers)
                has_auth_header = any(k.lower() == "authorization" for k in active_headers)
            url = next_url
            continue
        if outcome.get("auth_required"):
            return {"ok": False, "status": outcome["status"], "url": url, "error": "此页面需要登录或授权，请使用工作页"}
        break

    if save_target is not None:
        status = outcome["status"]
        mime = outcome.get("mime", "")
        if outcome.get("failed") or not (200 <= status < 300):
            _atomic_progress(progress_file, {
                "phase": "failed", "status": status, "error": f"下载失败，HTTP 状态码 {status}",
                "updated_at": int(time.time() * 1000),
            })
            checked(False, f"下载失败，HTTP 状态码 {status}")
        from artifact_io import publish
        receipt = publish(
            save_target,
            lambda staged: _move_part_to_staging(part_path, staged),
            precomputed_sha256=outcome.get("sha256"),
        )
        if meta_path:
            meta_path.unlink(missing_ok=True)
        final_receipt = {
            "ok": True,
            "status": status,
            "url": url,
            "path": receipt["path"],
            "bytes": receipt["bytes"],
            "sha256": receipt["sha256"],
            "resumed": bool(outcome.get("resumed")),
            "content_type": mime or "application/octet-stream",
            **({"etag": outcome["etag"]} if outcome.get("etag") else {}),
            **({"backup": receipt["backup"]} if receipt.get("backup") else {}),
        }
        _atomic_progress(progress_file, {
            "phase": "completed",
            "bytes_done": receipt["bytes"],
            "bytes_total": receipt["bytes"],
            "sha256": receipt["sha256"],
            "path": receipt["path"],
            "resumed": bool(outcome.get("resumed")),
            "updated_at": int(time.time() * 1000),
        })
        return final_receipt

    status, mime, raw_bytes, encoding = outcome["status"], outcome["mime"], outcome["body"], outcome["encoding"]
    safe_headers = _sanitize_response_headers(outcome.get("headers", {}))
    if method == "HEAD" or status in (204, 205, 304):
        return {
            "ok": 200 <= status < 400,
            "status": status,
            "url": url,
            "title": "",
            "content_type": mime,
            "format": fmt,
            "bytes": 0,
            "text": "",
            "offset": 0,
            "next_offset": None,
            "total_chars": 0,
            "links": [],
            "headers": safe_headers,
        }

    if 200 <= status < 300 and status != 206:
        ext = BINARY_TYPES.get(mime)
        if ext:
            checked(not raw_bytes.startswith(b"MZ"), "文件头与响应类型不符，请显式提供 save_path")
        if ext == ".zip" or ext in PASSIVE_OFFICE_ZIP_TYPES:
            checked(raw_bytes.startswith((b"PK\x03\x04", b"PK\x05\x06")), "无法识别 ZIP 容器，请显式提供 save_path")
            detected = _office_zip_extension(raw_bytes)
            checked(detected, "无法识别 ZIP 容器，请显式提供 save_path")
            ext = detected if ext in {".zip", detected} else ".zip"
        if mime in ("", "application/octet-stream"):
            ext = _generic_binary_extension(raw_bytes)
            checked(ext, "无法识别二进制类型，请显式提供 save_path")
        if ext:
            return _stage_binary(raw_bytes, ext, mime, status, url, method)

    if mime in ("text/html", "application/xhtml+xml"):
        soup = BeautifulSoup(raw_bytes, "lxml", from_encoding=encoding)
        title = soup.title.get_text(" ", strip=True) if soup.title else ""
        for el in soup.select("script,style,noscript,nav,footer,template,head,[hidden]"):
            el.decompose()
        main_el = soup.find("main")
        if main_el is not None:
            body = main_el
        else:
            articles = soup.find_all("article")
            body = articles[0] if len(articles) == 1 else (soup.body or soup)
        seen = set()
        for el in body.select("a[href]"):
            href = urljoin(url, el.get("href", ""))
            if urlsplit(href).scheme in ("http", "https") and href not in seen:
                links.append({"label": el.get_text(" ", strip=True)[:180], "url": href[:2048]})
                seen.add(href)
            if len(links) >= 30:
                break
        if fmt == "raw_html":
            content = _decode_text_bytes(raw_bytes, encoding)
        elif fmt == "markdown":
            content = _html_to_markdown(body, url)
        else:
            content = "\n".join(s.strip() for s in body.stripped_strings if s.strip())
    else:
        content = _decode_text_bytes(raw_bytes, encoding)
    retry_after = outcome.get("headers", {}).get("retry-after") if status == 429 else None
    raw_error_body = _decode_text_bytes(raw_bytes, encoding) if (is_local and status >= 400 and raw_bytes) else None
    return {
        "ok": 200 <= status < 300,
        "status": status,
        "url": url,
        "title": title,
        "content_type": mime,
        "format": fmt,
        "bytes": len(raw_bytes),
        "text": content[offset : offset + limit],
        "offset": offset,
        "next_offset": offset + limit if offset + limit < len(content) else None,
        "total_chars": len(content),
        "links": links,
        "headers": safe_headers,
        **({"error_body": raw_error_body} if raw_error_body is not None else {}),
        **({"retry_after": retry_after} if retry_after else {}),
    }


if __name__ == "__main__":
    try:
        payload = json.loads(sys.stdin.read() or "{}")
        from project_space import folder_scope
        from worker import DESKTOP
        proj = payload.get("project_root")
        with folder_scope(proj):
            result = web_fetch(payload, desktop=DESKTOP)
    except Exception as exc:
        result = {"ok": False, "error": str(exc)[:500]}
    sys.stdout.write(json.dumps(result, ensure_ascii=False))
    sys.stdout.flush()
