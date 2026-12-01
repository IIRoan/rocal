import contextlib
import io
import socket
import ssl
import unittest
from email.message import Message
from http.client import IncompleteRead
from unittest.mock import patch
from urllib.error import HTTPError, URLError

import api


class Response:
    def __init__(self, body=b"{}", failure=None):
        self.body = body
        self.failure = failure
        self.headers = Message()
        self.closed = False

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.closed = True

    def read(self, _):
        if self.failure:
            raise self.failure
        return self.body


class RequestTests(unittest.TestCase):
    def setUp(self):
        self.output = io.StringIO()
        self.stderr = contextlib.redirect_stderr(self.output)
        self.stderr.__enter__()
        self.opener_patch = patch.object(api, "build_opener")
        self.opener = self.opener_patch.start().return_value
        self.sleep_patch = patch("time.sleep")
        self.sleep = self.sleep_patch.start()
        self.addCleanup(self.stderr.__exit__, None, None, None)
        self.addCleanup(self.opener_patch.stop)
        self.addCleanup(self.sleep_patch.stop)

    def test_connection_timeout_is_retried_and_success_returns_the_response(self):
        self.opener.open.side_effect = [URLError(TimeoutError()), Response(b"verified")]
        body, _ = api.request("https://ghcr.io/token")
        self.assertEqual(body, b"verified")
        self.assertEqual(self.opener.open.call_count, 2)
        self.sleep.assert_called_once_with(1)

    def test_incomplete_response_is_closed_before_retry(self):
        first = Response(failure=IncompleteRead(b"partial", 100))
        self.opener.open.side_effect = [first, Response(b"complete")]
        self.assertEqual(api.request("https://www.postgresql.org/versions.json")[0], b"complete")
        self.assertTrue(first.closed)

    def test_temporary_server_error_is_retried(self):
        self.opener.open.side_effect = [HTTPError("https://ghcr.io/v2/", 503, "Unavailable", Message(), None), Response()]
        api.request("https://ghcr.io/v2/")
        self.assertEqual(self.opener.open.call_count, 2)

    def test_rate_limit_delay_is_bounded(self):
        headers = Message()
        headers["Retry-After"] = "100000"
        self.opener.open.side_effect = [HTTPError("https://ghcr.io/v2/", 429, "Limited", headers, None), Response()]
        api.request("https://ghcr.io/v2/")
        self.sleep.assert_called_once_with(5)

    def test_auth_failure_preserves_http_error_without_retry(self):
        error = HTTPError("https://ghcr.io/v2/", 403, "Forbidden", Message(), None)
        self.opener.open.side_effect = error
        with self.assertRaises(HTTPError) as caught:
            api.request("https://ghcr.io/v2/")
        self.assertIs(caught.exception, error)
        self.assertEqual(self.opener.open.call_count, 1)
        self.sleep.assert_not_called()

    def test_certificate_failure_fails_closed_without_retry(self):
        self.opener.open.side_effect = URLError(ssl.SSLCertVerificationError(1, "untrusted"))
        with self.assertRaises(OSError):
            api.request("https://ghcr.io/v2/")
        self.assertEqual(self.opener.open.call_count, 1)
        self.sleep.assert_not_called()
        self.assertIn("certificate", self.output.getvalue())

    def test_patch_with_unknown_outcome_is_not_replayed(self):
        self.opener.open.side_effect = URLError(TimeoutError())
        with self.assertRaises(OSError):
            api.request("https://kubernetes.default.svc/apis/example", patch=[{"op": "test", "path": "/x", "value": "y"}])
        self.assertEqual(self.opener.open.call_count, 1)
        self.assertEqual(self.opener.open.call_args.args[0].method, "PATCH")
        self.sleep.assert_not_called()

    def test_patch_conflict_remains_available_to_compare_and_swap_caller(self):
        error = HTTPError("https://kubernetes.default.svc/api/example", 409, "Conflict", Message(), None)
        self.opener.open.side_effect = error
        with self.assertRaises(HTTPError) as caught:
            api.request("https://kubernetes.default.svc/api/example", patch=[])
        self.assertEqual(caught.exception.code, 409)
        self.assertEqual(self.opener.open.call_count, 1)

    def test_exhausted_dns_failure_has_safe_context_and_a_fixed_attempt_limit(self):
        secret = "sensitive-upstream-content"
        self.opener.open.side_effect = URLError(socket.gaierror(-3, secret))
        with self.assertRaises(OSError) as caught:
            api.request("https://operator:password@ghcr.io/token?secret=" + secret, token=secret)
        self.assertEqual(self.opener.open.call_count, 3)
        self.assertEqual([call.args[0] for call in self.sleep.call_args_list], [1, 2])
        combined = self.output.getvalue() + str(caught.exception)
        self.assertIn("ghcr.io", combined)
        self.assertIn("registry-auth", combined)
        self.assertIn("dns", combined)
        self.assertNotIn(secret, combined)
        self.assertNotIn("operator", combined)
        self.assertNotIn("password", combined)

    def test_response_size_limit_does_not_retry_or_return_partial_content(self):
        self.opener.open.return_value = Response(b"x" * 2_000_001)
        with self.assertRaisesRegex(ValueError, "response too large"):
            api.request("https://ghcr.io/v2/")
        self.assertEqual(self.opener.open.call_count, 1)

    def test_redirect_is_not_retried_or_followed(self):
        self.opener.open.side_effect = HTTPError("https://ghcr.io/v2/", 302, "Found", Message(), None)
        with self.assertRaises(HTTPError):
            api.request("https://ghcr.io/v2/")
        self.assertEqual(self.opener.open.call_count, 1)
        self.assertIsNone(api.NoRedirect().redirect_request(None, None, 302, "Found", {}, "https://elsewhere.test/"))


if __name__ == "__main__":
    unittest.main()
