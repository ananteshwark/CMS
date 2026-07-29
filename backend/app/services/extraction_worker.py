"""Background extraction worker: pulls queued ingestion files, extracts text,
calls Claude, and creates PENDING_VALIDATION contract records."""
import logging
import queue
import threading

from ..database import SessionLocal
from ..models import (
    Contract,
    ContractStatus,
    IngestionFile,
    IngestionStatus,
    PromptTemplate,
    utcnow,
)
from .extraction import ExtractionError, extract_contract_data
from .dates import derive_dates, parse_date
from .text_extraction import TextExtractionError, extract_text

log = logging.getLogger(__name__)

extraction_queue: "queue.Queue[int]" = queue.Queue()


def get_active_prompt(db) -> PromptTemplate | None:
    return (
        db.query(PromptTemplate)
        .filter(PromptTemplate.is_active.is_(True))
        .order_by(PromptTemplate.version.desc())
        .first()
    )


def process_file(ingestion_id: int) -> None:
    db = SessionLocal()
    try:
        record = db.get(IngestionFile, ingestion_id)
        if record is None or record.status not in (
            IngestionStatus.QUEUED,
            IngestionStatus.FAILED,
        ):
            return
        record.status = IngestionStatus.EXTRACTING
        record.error = None
        db.commit()

        try:
            text = extract_text(record.path)
        except (TextExtractionError, OSError) as exc:
            _mark_failed(db, record, f"Text extraction failed: {exc}")
            return

        prompt = get_active_prompt(db)
        if prompt is None:
            _mark_failed(db, record, "No active extraction prompt template configured")
            return

        try:
            result = extract_contract_data(text, prompt.content)
        except ExtractionError as exc:
            _mark_failed(db, record, str(exc))
            return

        record.status = IngestionStatus.EXTRACTED
        usage = result.get("usage") or {}
        record.input_tokens = usage.get("input_tokens")
        record.output_tokens = usage.get("output_tokens")
        db.commit()

        data = result["data"]

        # Deterministic guard: never record a known organization entity as the vendor
        from .org_entities import apply_org_entity_guard
        from .settings_store import get_setting

        data, org_corrected = apply_org_entity_guard(data, get_setting(db, "organization_entities"))

        start = parse_date(data.get("start_date"))
        end = parse_date(data.get("end_date"))
        start, end, derived = derive_dates(start, end, data.get("contract_tenure"))
        if org_corrected:
            # Flag both parties for validator review (highlighted like derived fields;
            # field names match the validation form: vendor_name_raw, signing_entity)
            derived = sorted(set(derived) | {"signing_entity", "vendor_name_raw"})

        contract = Contract(
            signing_entity=data.get("signing_entity"),
            vendor_name_raw=data.get("vendor"),
            vendor_address=data.get("vendor_address"),
            start_date=start,
            end_date=end,
            contract_tenure=data.get("contract_tenure"),
            po_number=data.get("po_number"),
            contract_value=data.get("contract_value"),
            currency=data.get("currency") or "INR",
            iks_signing_authority=data.get("iks_signing_authority"),
            vendor_signing_authority=data.get("vendor_signing_authority"),
            contract_service=data.get("contract_service"),
            service_summary=data.get("service_summary"),
            payment_term=data.get("payment_term"),
            notice_period=data.get("notice_period"),
            line_items=data.get("line_items") or [],
            contract_link=record.path,  # auto-filled by the system, never extracted
            status=ContractStatus.PENDING_VALIDATION,
            raw_extracted=data,
            extracted_text=text[:200_000],  # for full-text search
            confidence=result["confidence"],
            derived_fields=derived,
            extraction_model=result.get("model"),
            prompt_version=prompt.version,
            ingestion_file_id=record.id,
        )
        db.add(contract)
        db.flush()
        if org_corrected:
            from ..audit import log_action

            log_action(
                db, "contract", contract.sr_no, "AUTO_CORRECT_ORG_ENTITY", user_id=None,
                new_value="Swapped vendor/signing entity: an organization entity was extracted as the vendor",
            )
        record.contract_id = contract.sr_no
        record.status = IngestionStatus.PENDING_VALIDATION
        record.processed_at = utcnow()
        db.commit()
        log.info("Extracted %s -> contract sr_no=%s", record.filename, contract.sr_no)
    except Exception:
        log.exception("Unexpected error processing ingestion %s", ingestion_id)
        db.rollback()
        record = db.get(IngestionFile, ingestion_id)
        if record is not None:
            _mark_failed(db, record, "Internal error during extraction (see server logs)")
    finally:
        db.close()


def _mark_failed(db, record, message: str) -> None:
    """Mark an ingestion record FAILED, persist it, and alert admins (best-effort)."""
    record.status = IngestionStatus.FAILED
    record.error = message
    db.commit()
    try:
        from .failure_alerts import notify_extraction_failure

        notify_extraction_failure(db, record, message)
    except Exception:
        log.exception("Extraction-failure alert error for ingestion %s", record.id)


def _worker_loop():
    while True:
        ingestion_id = extraction_queue.get()
        if ingestion_id is None:  # shutdown sentinel
            break
        process_file(ingestion_id)
        extraction_queue.task_done()


def start_worker() -> threading.Thread:
    thread = threading.Thread(target=_worker_loop, daemon=True, name="extraction-worker")
    thread.start()
    # Re-queue anything left mid-flight from a previous run
    db = SessionLocal()
    try:
        for record in (
            db.query(IngestionFile)
            .filter(IngestionFile.status.in_([IngestionStatus.QUEUED, IngestionStatus.EXTRACTING]))
            .all()
        ):
            if record.status == IngestionStatus.EXTRACTING:
                record.status = IngestionStatus.QUEUED
            extraction_queue.put(record.id)
        db.commit()
    finally:
        db.close()
    return thread
