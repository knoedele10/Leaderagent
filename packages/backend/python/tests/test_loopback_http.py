"""Queries to a local model must not use env proxies or follow redirects."""

from http.server import BaseHTTPRequestHandler, HTTPServer
import os
from threading import Thread
from urllib.error import HTTPError
from urllib.request import Request
import unittest
from unittest.mock import patch

from analysis_agent.loopback_http import open_loopback


class LoopbackHttpTest(unittest.TestCase):
    def test_bypasses_environment_proxy_and_rejects_redirect(self):
        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                if self.path == "/redirect":
                    self.send_response(302)
                    self.send_header("Location", "/models")
                else:
                    self.send_response(200)
                self.end_headers()

            def log_message(self, fmt, *args):
                pass

        with HTTPServer(("127.0.0.1", 0), Handler) as server:
            worker = Thread(target=server.serve_forever, daemon=True)
            worker.start()
            local = f"http://127.0.0.1:{server.server_port}"
            try:
                with patch.dict(os.environ, {"HTTP_PROXY": "http://127.0.0.1:1", "NO_PROXY": ""}):
                    with open_loopback(Request(f"{local}/models"), timeout=2) as response:
                        self.assertEqual(response.status, 200)
                    with self.assertRaises(HTTPError) as error:
                        open_loopback(Request(f"{local}/redirect"), timeout=2)
                    self.assertEqual(error.exception.code, 302)
            finally:
                server.shutdown()
                worker.join(timeout=3)
