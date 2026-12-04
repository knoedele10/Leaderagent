"""Loopback transport for local models: never use environment proxies or redirects."""

from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener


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
