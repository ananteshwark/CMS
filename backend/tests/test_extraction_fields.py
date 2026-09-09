"""Extraction covers every field the validation form asks for.

Two gaps: `savings_amount` and `phi_shared` are on the form but were never
extracted, so a validator retyped them from a document that already stated
them; and admin-defined custom fields were invisible to the model entirely,
because they are created at runtime and the schema was a constant.

The custom-field tests drive the real dispatcher with the provider stubbed, so
they assert on the prompt and schema actually sent — the two things that decide
whether the model can answer at all.
"""
import uuid

import pytest

from app.models import Contract, CustomFieldDef, IngestionFile, IngestionStatus
from app.services import extraction_common as EC


@pytest.fixture
def custom_fields(client):
    """A representative set: one of every type the admin UI offers."""
    from app.database import SessionLocal
    session = SessionLocal()
    prefix = uuid.uuid4().hex[:6]
    keys = {}
    try:
        for i, (suffix, label, kind, options) in enumerate([
            ("centre", "Cost Centre", "text", None),
            ("tier", "Risk Tier", "select", ["Low", "Medium", "High"]),
            ("due", "Audit Due", "date", None),
            ("heads", "Headcount Covered", "number", None),
            ("offshore", "Offshore Delivery", "bool", None),
        ]):
            key = f"{prefix}_{suffix}"
            keys[suffix] = key
            session.add(CustomFieldDef(key=key, label=label, field_type=kind,
                                       options=options, sort_order=i, active=True))
        session.commit()
        yield keys
        session.query(CustomFieldDef).filter(
            CustomFieldDef.key.in_(list(keys.values()))).delete(synchronize_session=False)
        session.commit()
    finally:
        session.close()


@pytest.fixture
def call_extraction(client, tmp_path):
    """Run the worker through the real dispatcher with the provider stubbed.

    Depends on `client` because the schema is created by the app's lifespan;
    without it this passes only when some other test happened to run first.

    Returns the prompt and schema the provider was handed, plus the contract —
    the prompt and schema are what decide whether the model can answer.
    """
    from unittest.mock import patch
    from app.database import SessionLocal
    from app.services.extraction_worker import process_file
    from app.services.pdf import text_to_pdf

    def _run(returned_data: dict):
        path = tmp_path / f"{uuid.uuid4().hex}.pdf"
        # Has to read as signed, or the pipeline archives it before the model is
        # ever called — see test_signed_documents.py.
        path.write_bytes(text_to_pdf(
            "AGREEMENT",
            "IN WITNESS WHEREOF the parties have executed this Agreement.\n"
            "Signed for and on behalf of ABC Ltd\nName: Rakesh Sharma\nTitle: Director"))
        session = SessionLocal()
        record = IngestionFile(path=str(path), filename=path.name, sha256=uuid.uuid4().hex * 2,
                               size_bytes=path.stat().st_size, status=IngestionStatus.QUEUED)
        session.add(record)
        session.commit()
        ingestion_id = record.id
        session.close()

        seen = {}

        def backend(prompt, model, api_key, schema=None):
            seen["prompt"] = prompt
            seen["schema"] = schema
            return {"data": dict(returned_data), "confidence": {}, "model": "test",
                    "usage": {"input_tokens": 1, "output_tokens": 1}}

        with patch("app.services.extraction._backend", return_value=backend):
            process_file(ingestion_id)

        session = SessionLocal()
        try:
            contract = session.query(Contract).filter(
                Contract.ingestion_file_id == ingestion_id).one()
            session.expunge(contract)
        finally:
            session.close()
        return seen, contract
    return _run


class TestTheFormFields:
    def test_the_schema_covers_the_new_fields(self):
        properties = EC.EXTRACTION_SCHEMA["properties"]["data"]["properties"]
        assert properties["savings_amount"]["type"] == ["number", "null"]
        assert properties["phi_shared"]["type"] == ["boolean", "null"]

    def test_they_get_a_confidence_like_every_other_scalar(self):
        confidence = EC.EXTRACTION_SCHEMA["properties"]["confidence"]["properties"]
        assert "savings_amount" in confidence and "phi_shared" in confidence

    def test_the_model_is_told_what_they_mean(self):
        """Guidance lives in the appended instruction, not only in the prompt
        template: the template is stored per install, and an existing one would
        never gain a rule added to the file on disk."""
        assert "savings_amount is" in EC.JSON_FORMAT_INSTRUCTION
        assert "Protected Health Information" in EC.JSON_FORMAT_INSTRUCTION

    def test_they_reach_the_contract(self, call_extraction):
        _seen, contract = call_extraction(
            {"vendor": "Acme Ltd", "savings_amount": 125000, "phi_shared": True})
        assert float(contract.savings_amount) == 125000.0
        assert contract.phi_shared is True

    def test_every_form_field_is_extracted(self):
        """The list the validation form renders, minus what the system fills in
        itself. A field on the form that extraction ignores is one a validator
        retypes from a document that already states it."""
        # vendor_id/department_id resolve from the extracted names; line_items,
        # custom_fields and contract_type/tags are handled as their own shapes.
        form_fields = {
            "signing_entity", "vendor_address", "start_date", "end_date",
            "contract_tenure", "po_number", "contract_value", "savings_amount",
            "currency", "iks_signing_authority", "vendor_signing_authority",
            "contract_service", "service_summary", "payment_term", "notice_period",
            "contract_type", "location", "phi_shared",
        }
        missing = form_fields - set(EC.EXTRACTED_FIELDS)
        assert not missing, f"on the validation form but never extracted: {sorted(missing)}"


class TestCustomFields:
    def test_they_are_in_the_schema(self, custom_fields, call_extraction):
        seen, _contract = call_extraction({"vendor": "Acme Ltd"})
        properties = seen["schema"]["properties"]["data"]["properties"]["custom_fields"]["properties"]
        # A subset, not an exact set: the definitions are global, and other
        # tests in the run define their own. Asserting equality here would make
        # this test fail because of somebody else's fixture.
        assert set(custom_fields.values()) <= set(properties)

    def test_a_select_is_constrained_to_its_options(self, custom_fields, call_extraction):
        """Without the enum the model invents a value the form then refuses."""
        seen, _contract = call_extraction({"vendor": "Acme Ltd"})
        properties = seen["schema"]["properties"]["data"]["properties"]["custom_fields"]["properties"]
        assert properties[custom_fields["tier"]]["enum"] == ["Low", "Medium", "High", None]

    def test_the_prompt_names_each_field_and_its_type(self, custom_fields, call_extraction):
        """The label is the only description of what to look for — these fields
        exist only in this install."""
        seen, _contract = call_extraction({"vendor": "Acme Ltd"})
        prompt = seen["prompt"]
        assert f'{custom_fields["centre"]}: "Cost Centre"' in prompt
        assert "exactly one of: Low, Medium, High" in prompt
        assert "a date as YYYY-MM-DD" in prompt

    def test_extracted_values_land_on_the_contract(self, custom_fields, call_extraction):
        _seen, contract = call_extraction({
            "vendor": "Acme Ltd",
            "custom_fields": {custom_fields["centre"]: "CC-4821",
                              custom_fields["due"]: "2027-03-31"},
        })
        assert contract.custom_fields[custom_fields["centre"]] == "CC-4821"
        assert contract.custom_fields[custom_fields["due"]] == "2027-03-31"

    def test_values_are_coerced_to_the_field_type(self, custom_fields, call_extraction):
        """A value the form cannot render is worse than none: it shows up in the
        validation screen as a field nobody can fix."""
        _seen, contract = call_extraction({
            "vendor": "Acme Ltd",
            "custom_fields": {custom_fields["heads"]: "250",
                              custom_fields["offshore"]: "yes",
                              custom_fields["tier"]: "high"},
        })
        assert contract.custom_fields[custom_fields["heads"]] == 250.0
        assert contract.custom_fields[custom_fields["offshore"]] is True
        # Snapped to the defined option rather than kept as the model's casing.
        assert contract.custom_fields[custom_fields["tier"]] == "High"

    def test_an_undefined_key_is_dropped(self, custom_fields, call_extraction):
        _seen, contract = call_extraction({
            "vendor": "Acme Ltd",
            "custom_fields": {custom_fields["centre"]: "CC-1", "invented_key": "x"},
        })
        assert "invented_key" not in contract.custom_fields

    def test_an_unusable_value_is_dropped_not_stored(self, custom_fields, call_extraction):
        _seen, contract = call_extraction({
            "vendor": "Acme Ltd",
            "custom_fields": {custom_fields["heads"]: "not a number",
                              custom_fields["tier"]: "Critical"},   # not an option
        })
        assert custom_fields["heads"] not in contract.custom_fields
        assert custom_fields["tier"] not in contract.custom_fields

    def test_no_custom_fields_means_no_custom_section(self):
        """Most installs define none; those calls must be exactly as before.

        Asserted against the builder rather than a live extraction: the
        definitions are global state, so "this install has none" is not
        something a test can arrange for itself inside a shared run.
        """
        properties = EC.build_schema([])["properties"]["data"]["properties"]
        assert "custom_fields" not in properties
        assert "custom_fields" not in EC.EXTRACTION_SCHEMA["properties"]["data"]["properties"]
        assert EC.custom_field_guidance([]) == ""

    def test_an_extraction_with_no_definitions_stores_nothing(self, call_extraction):
        """Whatever a provider returns under custom_fields, only defined keys
        survive — so an install with none stores none."""
        _seen, contract = call_extraction(
            {"vendor": "Acme Ltd", "custom_fields": {"anything": "at all"}})
        assert contract.custom_fields == {}

    def test_an_inactive_field_is_not_asked_for(self, client, call_extraction):
        from app.database import SessionLocal
        key = f"inactive_{uuid.uuid4().hex[:6]}"
        session = SessionLocal()
        session.add(CustomFieldDef(key=key, label="Retired", field_type="text", active=False))
        session.commit()
        session.close()
        try:
            seen, _contract = call_extraction({"vendor": "Acme Ltd"})
            properties = seen["schema"]["properties"]["data"]["properties"]
            assert key not in (properties.get("custom_fields") or {}).get("properties", {})
        finally:
            session = SessionLocal()
            session.query(CustomFieldDef).filter(CustomFieldDef.key == key).delete()
            session.commit()
            session.close()


class TestCleanCustomFields:
    DEFS = [
        {"key": "n", "label": "N", "field_type": "number", "options": None},
        {"key": "b", "label": "B", "field_type": "bool", "options": None},
        {"key": "s", "label": "S", "field_type": "select", "options": ["Low", "High"]},
        {"key": "t", "label": "T", "field_type": "text", "options": None},
    ]

    @pytest.mark.parametrize("raw,expected", [
        ({"n": 12}, {"n": 12.0}),
        ({"n": "12.5"}, {"n": 12.5}),
        ({"n": "twelve"}, {}),
        ({"b": True}, {"b": True}),
        ({"b": "no"}, {"b": False}),
        ({"b": "maybe"}, {}),
        ({"s": "low"}, {"s": "Low"}),
        ({"s": "Critical"}, {}),
        ({"t": "  spaced  "}, {"t": "spaced"}),
        ({"t": ""}, {}),
        ({"t": None}, {}),
        ({"unknown": "x"}, {}),
    ])
    def test_coercion(self, raw, expected):
        assert EC.clean_custom_fields(raw, self.DEFS) == expected

    def test_a_non_dict_is_not_an_error(self):
        """Providers return odd shapes; a bad one costs the custom fields, not
        the extraction."""
        assert EC.clean_custom_fields("nope", self.DEFS) == {}
        assert EC.clean_custom_fields(None, self.DEFS) == {}
