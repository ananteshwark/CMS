"""Contract data extraction via the Anthropic Claude API (Module 2).

Uses structured outputs (output_config.format json_schema) so the response is
guaranteed to be valid JSON matching the register schema, with a parallel
per-field confidence object. Retries with exponential backoff (3 attempts).
"""
import logging
import time

import anthropic

from ..config import settings

log = logging.getLogger(__name__)

# Field list mirrors the organization's 15-column contract register.
EXTRACTED_FIELDS = [
    "signing_entity",
    "vendor",
    "vendor_address",
    "start_date",
    "end_date",
    "contract_tenure",
    "department",
    "po_number",
    "contract_value",
    "currency",
    "iks_signing_authority",
    "vendor_signing_authority",
    "contract_service",
    "service_summary",
]

_STRING_OR_NULL = {"type": ["string", "null"]}

EXTRACTION_SCHEMA = {
    "type": "object",
    "properties": {
        "data": {
            "type": "object",
            "properties": {
                "signing_entity": _STRING_OR_NULL,
                "vendor": _STRING_OR_NULL,
                "vendor_address": _STRING_OR_NULL,
                "start_date": _STRING_OR_NULL,
                "end_date": _STRING_OR_NULL,
                "contract_tenure": _STRING_OR_NULL,
                "department": _STRING_OR_NULL,
                "po_number": _STRING_OR_NULL,
                "contract_value": {"type": ["number", "null"]},
                "currency": _STRING_OR_NULL,
                "iks_signing_authority": _STRING_OR_NULL,
                "vendor_signing_authority": _STRING_OR_NULL,
                "contract_service": _STRING_OR_NULL,
                "service_summary": _STRING_OR_NULL,
            },
            "required": EXTRACTED_FIELDS,
            "additionalProperties": False,
        },
        "confidence": {
            "type": "object",
            "properties": {f: {"type": "number"} for f in EXTRACTED_FIELDS},
            "required": EXTRACTED_FIELDS,
            "additionalProperties": False,
        },
    },
    "required": ["data", "confidence"],
    "additionalProperties": False,
}


class ExtractionError(Exception):
    pass


def _runtime_config() -> tuple[str | None, str]:
    """Admin-configured API key/model from the DB, falling back to env config."""
    from ..database import SessionLocal
    from .settings_store import get_setting

    db = SessionLocal()
    try:
        api_key = get_setting(db, "anthropic_api_key") or None
        model = get_setting(db, "claude_model") or settings.CLAUDE_MODEL
        return api_key, model
    finally:
        db.close()


def _client(api_key: str | None) -> anthropic.Anthropic:
    # Key from admin settings (server-side only) or the ANTHROPIC_API_KEY env
    # var via the SDK; never sent to the frontend.
    if api_key:
        return anthropic.Anthropic(api_key=api_key)
    return anthropic.Anthropic()


def extract_contract_data(document_text: str, prompt_template: str) -> dict:
    """Send document text to Claude; returns {"data": {...}, "confidence": {...}}.

    Raises ExtractionError after EXTRACTION_MAX_RETRIES failed attempts.
    """
    prompt = prompt_template.replace("{document_text}", document_text[:400_000])
    api_key, model = _runtime_config()
    client = _client(api_key)
    last_error: Exception | None = None

    for attempt in range(settings.EXTRACTION_MAX_RETRIES):
        try:
            with client.messages.stream(
                model=model,
                max_tokens=settings.CLAUDE_MAX_TOKENS,
                output_config={
                    "format": {"type": "json_schema", "schema": EXTRACTION_SCHEMA}
                },
                messages=[{"role": "user", "content": prompt}],
            ) as stream:
                response = stream.get_final_message()

            if response.stop_reason == "refusal":
                raise ExtractionError("Model declined to process this document")
            if response.stop_reason == "max_tokens":
                raise ExtractionError("Extraction output truncated (max_tokens)")

            import json

            text = next(b.text for b in response.content if b.type == "text")
            result = json.loads(text)
            data = result.get("data", {})
            if data.get("currency") in (None, ""):
                data["currency"] = "INR"
            return {
                "data": data,
                "confidence": result.get("confidence", {}),
                "model": response.model,
            }
        except (anthropic.RateLimitError, anthropic.InternalServerError, anthropic.APIConnectionError) as exc:
            last_error = exc
            wait = 2**attempt
            log.warning("Claude API transient error (attempt %d): %s — retrying in %ss", attempt + 1, exc, wait)
            time.sleep(wait)
        except anthropic.APIStatusError as exc:
            # Non-retryable client errors (bad request, auth, ...)
            raise ExtractionError(f"Claude API error {exc.status_code}: {exc.message}") from exc

    raise ExtractionError(f"Claude API failed after {settings.EXTRACTION_MAX_RETRIES} attempts: {last_error}")
