"""Model transport: direct loopback or public HTTPS, never with redirects."""

from functools import lru_cache
from http.client import HTTPSConnection
from ipaddress import IPv6Address, ip_address, ip_network
import json
import socket
from time import monotonic
from urllib.parse import urlencode, urlsplit
from urllib.request import HTTPSHandler, HTTPRedirectHandler, ProxyHandler, Request, build_opener


_METADATA_HOSTS = {"metadata", "metadata.google.internal", "metadata.azure.com", "metadata.tencentyun.com"}
_GLOBAL_V6 = ip_network("2000::/3")
_FAKE_DNS_V4 = ip_network("198.18.0.0/15")


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def is_loopback_url(url: str) -> bool:
    try:
        parsed = urlsplit(url)
        return parsed.scheme in ("http", "https") and parsed.hostname in ("127.0.0.1", "::1", "localhost")
    except ValueError:
        return False


def open_loopback(req: Request, *, timeout: float):
    if not is_loopback_url(req.full_url):
        raise ValueError("Model endpoint must be loopback.")
    return build_opener(ProxyHandler({}), _NoRedirect()).open(req, timeout=timeout)


class _PinnedHTTPS(HTTPSHandler):
    def __init__(self, peer: str):
        super().__init__()
        self.peer = peer

    def https_open(self, req):
        peer = self.peer

        class Connection(HTTPSConnection):
            def connect(self):
                self._create_connection = lambda address, *args: socket.create_connection((peer, address[1]), *args)
                super().connect()

        return self.do_open(Connection, req, context=self._context)


def _is_public(address: str) -> bool:
    ip = ip_address(address)
    if not ip.is_global or ip.is_multicast or ip.is_reserved:
        return False
    if isinstance(ip, IPv6Address):
        return ip in _GLOBAL_V6 and ip.ipv4_mapped is None and ip.sixtofour is None and ip.scope_id is None
    return True


@lru_cache(maxsize=32)
def _resolve_fake_dns(host: str, _minute: int) -> tuple[str, ...]:
    # Some local DNS proxies return synthetic benchmark addresses. Never connect to those addresses.
    url = "https://1.1.1.1/dns-query?" + urlencode({"name": host, "type": "A"})
    req = Request(url, headers={"Accept": "application/dns-json"})
    with build_opener(ProxyHandler({}), _NoRedirect()).open(req, timeout=4) as reply:
        data = json.loads(reply.read(64 * 1024))
    return tuple(answer["data"] for answer in data.get("Answer", []) if answer.get("type") == 1)


def open_model_url(req: Request, timeout: float):
    url = req.full_url
    parsed = urlsplit(url)
    host = parsed.hostname
    port = parsed.port
    if (
        not host or port == 0 or req.host != parsed.netloc or "?" in url or req.fragment is not None
        or any(c in parsed.netloc for c in "@%\\")
    ):
        raise ValueError("Invalid model endpoint URL.")
    if is_loopback_url(url):
        return open_loopback(req, timeout=timeout)
    if parsed.scheme != "https":
        raise ValueError("Non-loopback model endpoints must use HTTPS.")
    if host.rstrip(".") in _METADATA_HOSTS:
        raise ValueError("Model endpoint must not be a metadata host.")

    try:
        literal = ip_address(host)
    except ValueError:
        literal = None
    peers = (str(literal),) if literal is not None else tuple(
        item[4][0] for item in socket.getaddrinfo(host, port or 443, type=socket.SOCK_STREAM)
    )
    if literal is None and peers and all(ip_address(peer) in _FAKE_DNS_V4 for peer in peers):
        peers = _resolve_fake_dns(host, int(monotonic() // 60))
    if not peers or any(not _is_public(peer) for peer in peers):
        raise ValueError("Model endpoint resolves to a restricted address.")
    peer = next((address for address in peers if ":" not in address), peers[0])
    return build_opener(ProxyHandler({}), _NoRedirect(), _PinnedHTTPS(peer)).open(req, timeout=timeout)
