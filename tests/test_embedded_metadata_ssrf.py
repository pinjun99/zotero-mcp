"""``_fetch_embedded_metadata`` must not fetch private or non-http(s) URLs.

``add_by_url`` and the DOI landing-page check pass caller- or
CrossRef-supplied URLs to this helper. The open-access PDF path already
refuses loopback, RFC1918, link-local and non-http(s) targets, and
re-checks every redirect. This fetch did not.
"""

from unittest.mock import MagicMock

import pytest
from conftest import DummyContext

from zotero_mcp.tools import _helpers, write


def _html_response(body="<html><head></head><body></body></html>", url="https://example.com/a"):
    resp = MagicMock()
    resp.status_code = 200
    resp.headers = {"Content-Type": "text/html"}
    resp.encoding = "utf-8"
    resp.url = url
    resp.raise_for_status = MagicMock()
    resp.iter_content = MagicMock(return_value=[body.encode("utf-8")])
    resp.close = MagicMock()
    return resp


def _redirect_response(location):
    resp = MagicMock()
    resp.status_code = 302
    resp.headers = {"Location": location}
    resp.close = MagicMock()
    return resp


@pytest.fixture
def dummy_ctx():
    return DummyContext()


class TestEmbeddedMetadataSsrfGuard:
    def test_rejects_loopback_without_fetching(self, monkeypatch, dummy_ctx):
        called = []
        monkeypatch.setattr(write.requests, "get", lambda *a, **k: called.append(1))

        meta, reason = write._fetch_embedded_metadata("http://127.0.0.1:23119/api/users/0", dummy_ctx)

        assert meta is None
        assert called == []
        assert reason

    def test_rejects_cloud_metadata_without_fetching(self, monkeypatch, dummy_ctx):
        called = []
        monkeypatch.setattr(write.requests, "get", lambda *a, **k: called.append(1))

        meta, reason = write._fetch_embedded_metadata("http://169.254.169.254/latest/meta-data/", dummy_ctx)

        assert meta is None
        assert called == []
        assert reason

    def test_rejects_private_range_without_fetching(self, monkeypatch, dummy_ctx):
        called = []
        monkeypatch.setattr(write.requests, "get", lambda *a, **k: called.append(1))

        meta, reason = write._fetch_embedded_metadata("http://10.0.0.5/secret", dummy_ctx)

        assert meta is None
        assert called == []
        assert reason

    def test_rejects_non_http_scheme_without_fetching(self, monkeypatch, dummy_ctx):
        called = []
        monkeypatch.setattr(write.requests, "get", lambda *a, **k: called.append(1))

        for url in ("file:///etc/passwd", "gopher://127.0.0.1/x"):
            meta, reason = write._fetch_embedded_metadata(url, dummy_ctx)
            assert meta is None
            assert reason
        assert called == []

    def test_rejects_redirect_to_private_host(self, monkeypatch, dummy_ctx):
        monkeypatch.setattr(
            _helpers,
            "_url_resolves_to_public_host",
            lambda url: "evil.example" in url,
        )
        fetched = []

        def fake_get(url, **kwargs):
            fetched.append(url)
            # requests follows redirects by default. A mock that ignores that
            # would hide a missing allow_redirects=False on the base commit.
            if kwargs.get("allow_redirects", True) and "evil.example" in url:
                fetched.append("http://127.0.0.1:23119/api")
                return _html_response(url="http://127.0.0.1:23119/api")
            return _redirect_response("http://127.0.0.1:23119/api")

        monkeypatch.setattr(write.requests, "get", fake_get)

        meta, reason = write._fetch_embedded_metadata("https://evil.example/paper", dummy_ctx)

        assert meta is None
        assert fetched == ["https://evil.example/paper"]
        assert reason

    def test_public_http_url_is_still_fetched(self, monkeypatch, dummy_ctx):
        monkeypatch.setattr(_helpers, "_url_resolves_to_public_host", lambda url: True)
        fetched = []

        def fake_get(url, **kwargs):
            fetched.append((url, kwargs.get("allow_redirects", True)))
            return _html_response(
                "<html><head><meta name='citation_title' content='A Paper'/></head></html>",
                url=url,
            )

        monkeypatch.setattr(write.requests, "get", fake_get)

        meta, reason = write._fetch_embedded_metadata("https://example.com/a", dummy_ctx)

        assert reason == ""
        assert meta is not None
        assert meta.title == "A Paper"
        assert fetched == [("https://example.com/a", False)]
