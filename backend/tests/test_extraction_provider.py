"""Tests for the multi-provider extraction dispatcher."""
import pytest

from app.services import extraction
from app.services.extraction_common import (
    ExtractionError,
    finalize_result,
    parse_json,
)


def _set_provider(client, admin_headers, values):
    r = client.put("/api/settings", headers=admin_headers, json={"values": values})
    assert r.status_code == 200, r.text


class TestDispatch:
    def _patch_backends(self, monkeypatch):
        calls = {}

        def make(name):
            def backend(prompt, model, api_key):
                calls["provider"] = name
                calls["model"] = model
                calls["api_key"] = api_key
                calls["prompt"] = prompt
                return {"data": {"vendor": "X"}, "confidence": {}, "model": model}
            return backend

        monkeypatch.setattr("app.services.claude_extractor.run_claude", make("claude"))
        monkeypatch.setattr("app.services.openai_extractor.run_openai", make("openai"))
        monkeypatch.setattr("app.services.gemini_extractor.run_gemini", make("gemini"))
        return calls

    def test_selects_openai_with_its_key_and_model(self, client, admin_headers, monkeypatch):
        calls = self._patch_backends(monkeypatch)
        _set_provider(client, admin_headers, {
            "extraction_provider": "openai",
            "openai_api_key": "sk-test",
            "openai_model": "gpt-4o-mini",
        })
        out = extraction.extract_contract_data("DOC TEXT", "Extract: {document_text}")
        assert calls["provider"] == "openai"
        assert calls["model"] == "gpt-4o-mini"
        assert calls["api_key"] == "sk-test"
        assert "DOC TEXT" in calls["prompt"]
        assert out["data"]["vendor"] == "X"

    def test_selects_gemini(self, client, admin_headers, monkeypatch):
        calls = self._patch_backends(monkeypatch)
        _set_provider(client, admin_headers, {
            "extraction_provider": "gemini", "gemini_api_key": "AIza-test", "gemini_model": "gemini-1.5-flash",
        })
        extraction.extract_contract_data("D", "{document_text}")
        assert calls["provider"] == "gemini" and calls["model"] == "gemini-1.5-flash"

    def test_selects_custom_with_base_url(self, client, admin_headers, monkeypatch):
        calls = {}

        def backend(prompt, model, api_key, base_url):
            calls.update(provider="custom", model=model, api_key=api_key,
                         base_url=base_url, prompt=prompt)
            return {"data": {"vendor": "X"}, "confidence": {}, "model": model}

        monkeypatch.setattr("app.services.custom_extractor.run_custom", backend)
        _set_provider(client, admin_headers, {
            "extraction_provider": "custom",
            "custom_api_base": "http://localhost:8000/v1",
            "custom_api_key": "local-key",
            "custom_model": "my-slm-7b",
        })
        out = extraction.extract_contract_data("DOC TEXT", "{document_text}")
        assert calls["provider"] == "custom"
        assert calls["base_url"] == "http://localhost:8000/v1"
        assert calls["model"] == "my-slm-7b"
        assert calls["api_key"] == "local-key"
        assert "DOC TEXT" in calls["prompt"]
        assert out["data"]["vendor"] == "X"
        # reset for other tests
        _set_provider(client, admin_headers, {"extraction_provider": "claude"})

    def test_defaults_to_claude_for_unknown_provider(self, client, admin_headers, monkeypatch):
        calls = self._patch_backends(monkeypatch)
        _set_provider(client, admin_headers, {"extraction_provider": "bogus"})
        extraction.extract_contract_data("D", "{document_text}")
        assert calls["provider"] == "claude"
        # reset for other tests
        _set_provider(client, admin_headers, {"extraction_provider": "claude"})

    def test_masks_all_provider_keys(self, client, admin_headers):
        _set_provider(client, admin_headers, {
            "openai_api_key": "sk-secret", "gemini_api_key": "AIza-secret",
            "custom_api_key": "local-secret",
        })
        got = client.get("/api/settings", headers=admin_headers).json()
        assert got["openai_api_key"] == "********"
        assert got["gemini_api_key"] == "********"
        assert got["custom_api_key"] == "********"


class TestCommonHelpers:
    def test_parse_json_strips_code_fence(self):
        assert parse_json('```json\n{"a": 1}\n```') == {"a": 1}
        assert parse_json('{"a": 2}') == {"a": 2}

    def test_parse_json_invalid_raises(self):
        with pytest.raises(ExtractionError):
            parse_json("not json")

    def test_finalize_defaults_currency_and_validates_shape(self):
        out = finalize_result({"data": {"vendor": "V"}, "confidence": {"vendor": 0.9}}, "m1")
        assert out["data"]["currency"] == "INR" and out["model"] == "m1"
        with pytest.raises(ExtractionError):
            finalize_result({"nope": 1}, "m1")
