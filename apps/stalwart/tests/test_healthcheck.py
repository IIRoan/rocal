import contextlib
import os
from pathlib import Path
import socket
import socketserver
import subprocess
import threading
import time
import unittest


SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "healthcheck.sh"


class ReadinessHandler(socketserver.StreamRequestHandler):
    def handle(self):
        proxy = self.rfile.readline().decode().strip()
        request = self.rfile.readline().decode().strip()
        self.server.requests.append((proxy, request))
        if not proxy.startswith("PROXY TCP4 "):
            return
        while self.rfile.readline().strip():
            pass
        if self.server.delay:
            time.sleep(self.server.delay)
        body = "private-backend-response"
        response = f"HTTP/1.1 {self.server.status} Test\r\nContent-Length: {len(body)}\r\nConnection: close\r\n\r\n{body}"
        with contextlib.suppress(BrokenPipeError):
            self.wfile.write(response.encode())


class ReadinessServer(socketserver.ThreadingTCPServer):
    daemon_threads = True


@contextlib.contextmanager
def readiness(status=200, delay=0):
    with ReadinessServer(("127.0.0.1", 0), ReadinessHandler) as server:
        server.status, server.delay, server.requests = status, delay, []
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        thread.start()
        try:
            yield server
        finally:
            server.shutdown()
            thread.join(timeout=2)


def probe(port):
    env = {**os.environ, "STALWART_HTTP_PORT": str(port), "ALL_PROXY": "http://192.0.2.1:9", "NO_PROXY": ""}
    return subprocess.run(["sh", str(SCRIPT)], env=env, capture_output=True, text=True, timeout=8)


class HealthcheckTests(unittest.TestCase):
    def test_invalid_port_is_rejected(self):
        result = probe("not-a-port")
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stdout, "")
        self.assertEqual(result.stderr, "")

    def test_ready_store_passes_with_the_required_proxy_header(self):
        with readiness() as server:
            result = probe(server.server_address[1])
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, "")
        self.assertTrue(server.requests[0][0].startswith("PROXY TCP4 "))
        self.assertEqual(server.requests[0][1], "GET /healthz/ready HTTP/1.1")

    def test_unavailable_store_fails_without_disclosing_the_response(self):
        with readiness(status=503) as server:
            result = probe(server.server_address[1])
        self.assertEqual(result.returncode, 22)
        self.assertEqual(result.stdout, "")
        self.assertNotIn("private-backend-response", result.stderr)

    def test_unresponsive_store_fails_at_the_request_deadline(self):
        with readiness(delay=5) as server:
            result = probe(server.server_address[1])
        self.assertEqual(result.returncode, 28)

    def test_absent_listener_fails(self):
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            result = probe(listener.getsockname()[1])
        self.assertEqual(result.returncode, 7)
