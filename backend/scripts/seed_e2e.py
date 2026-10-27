"""Seed the browser E2E scenarios. Dev/CI only — never run against real data.

Creates a contract whose PDF really is on disk and whose extracted text really
is what that PDF contains, so the risk pipeline has something to anchor to:
extraction -> segmentation -> risk match -> anchor -> shaded box. Wording is
chosen to trip the deterministic patterns in services/contract_risk, so the
specs assert on real findings rather than fixtures.

    cd backend && DATABASE_URL=sqlite:////tmp/e2e.db python scripts/seed_e2e.py

Prints the seeded ids as JSON; the specs read E2E_CONTRACT_SR.
"""
import io
import json
import os
import pathlib
import sys
from datetime import date

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent))

from PIL import Image  # noqa: E402

from app.auth import hash_password  # noqa: E402
from app.database import Base, SessionLocal, engine  # noqa: E402
from app.main import ensure_internal_entities  # noqa: E402
from app.migrations import run_migrations  # noqa: E402
from app.models import (  # noqa: E402
    ApprovalToken, Contract, ContractActionToken, ContractDraft, ContractStatus,
    Department, InternalEntity, LifecycleStatus, ShareAccess, User, UserRole,
    Vendor, VendorShareLink,
)
from app.services.letterhead import save_image  # noqa: E402
from app.services.master_lists import set_lists  # noqa: E402
from app.services.pdf import text_to_pdf  # noqa: E402
from app.services.text_extraction import extract_text  # noqa: E402

E2E_EMAIL = os.environ.get("E2E_EMAIL", "admin@example.com")
E2E_PASSWORD = os.environ.get("E2E_PASSWORD", "adminpass123")

BODY = """1. Term and Renewal
This Agreement shall commence on 1 January 2026 and shall automatically renew
for successive one-year terms unless notice is given ninety days in advance.

2. Indemnity
The Company shall indemnify and hold harmless the Vendor against any and all
claims arising out of or relating to the services provided under this Agreement.

3. Limitation of Liability
In no event shall the Vendor be liable for any indirect, incidental or
consequential damages. The Vendor's total liability shall not exceed the fees
paid in the preceding twelve months.

4. Warranties
The services are provided as-is. The Vendor disclaims all warranties, express
or implied, including any warranty of merchantability or fitness for purpose.

5. Fees
All fees are non-refundable. The Vendor may increase the fees on thirty days
written notice, at the sole discretion of the Vendor.

6. Termination
The Company shall not terminate this Agreement for convenience during the
initial term.
"""

# Usable against an empty database, so the whole setup is one command.
Base.metadata.create_all(bind=engine)
run_migrations()
# The internal-entity catalogue is populated by the app's startup, not by
# create_all. Bulk validate refuses a signing entity that is not in it, so the
# seed has to do the same thing the app does or nothing here can be validated.
ensure_internal_entities()

out = pathlib.Path("/tmp/e2e-docs"); out.mkdir(exist_ok=True)
pdf_path = out / "e2e-contract.pdf"
pdf_path.write_bytes(text_to_pdf("Master Services Agreement", BODY))

db = SessionLocal()

# The login the specs use. Seeded here so one command sets up everything.
if not db.query(User).filter(User.email == E2E_EMAIL).first():
    db.add(User(email=E2E_EMAIL, name="E2E Admin", role=UserRole.SUPER_ADMIN,
                hashed_password=hash_password(E2E_PASSWORD)))
    db.commit()

# Two reviewers for the multi-reviewer spec. Plain VIEWERs on purpose: a
# review can be sent to anyone, and a reviewer who holds no authoring role is
# the case that had no coverage.
for email, name in (("e2e-reviewer-one@example.com", "E2E Reviewer One"),
                    ("e2e-reviewer-two@example.com", "E2E Reviewer Two")):
    if not db.query(User).filter(User.email == email).first():
        db.add(User(email=email, name=name, role=UserRole.VIEWER,
                    hashed_password=hash_password(E2E_PASSWORD)))
db.commit()

v = db.query(Vendor).filter(Vendor.name == "E2E Vendor Ltd").first()
if v is None:
    v = Vendor(name="E2E Vendor Ltd", normalized_name="e2e vendor ltd"); db.add(v); db.flush()

c = db.query(Contract).filter(Contract.vendor_name_raw == "E2E Vendor Ltd").first()
if c is None:
    c = Contract(vendor_id=v.id, vendor_name_raw="E2E Vendor Ltd",
                 contract_service="Managed services", contract_type="MSA",
                 status=ContractStatus.VALIDATED, lifecycle_status=LifecycleStatus.ACTIVE,
                 contract_link=str(pdf_path), raw_extracted={}, confidence={})
    db.add(c)
c.contract_link = str(pdf_path)
# Extracted text must be what the PDF actually contains, or nothing can anchor.
c.extracted_text = extract_text(str(pdf_path))
db.commit()
sr = c.sr_no

# A pending contract for the validation-queue spec. Every mandatory field is
# filled (see MANDATORY_FIELDS in api/contracts_api): "Validate complete"
# skips rows that are missing any of them, so an incomplete row would make the
# spec assert on a no-op.
# The signing entity must be one the install actually knows: bulk validate
# refuses "signing entity is not a predefined internal entity". Take whatever
# the seeded catalogue holds rather than inventing a name.
entity = db.query(InternalEntity).filter(InternalEntity.deleted_at.is_(None)).first()
SIGNING_ENTITY = entity.name if entity else None

dept = db.query(Department).filter(Department.name == "E2E Department").first()
if dept is None:
    dept = Department(name="E2E Department"); db.add(dept); db.flush()

p = db.query(Contract).filter(Contract.vendor_name_raw == "E2E Pending Ltd").first()
if p is None:
    p = Contract(vendor_name_raw="E2E Pending Ltd", contract_service="Pending service",
                 contract_type="NDA", status=ContractStatus.PENDING_VALIDATION,
                 lifecycle_status=LifecycleStatus.ACTIVE,
                 signing_entity=SIGNING_ENTITY, department_id=dept.id,
                 po_number="PO-E2E-0001",
                 start_date=date(2026, 1, 1), end_date=date(2027, 1, 1),
                 contract_link=str(pdf_path), raw_extracted={}, confidence={},
                 extracted_text=c.extracted_text)
    db.add(p)
# Reset on every run: the validation spec validates this contract, so without
# this the setup is single-use and the second run of the suite fails on a row
# that is no longer in the queue.
p.status = ContractStatus.PENDING_VALIDATION
p.validated_at = None
db.commit()
pending_sr = p.sr_no

# A pending contract whose document is a Word file, for the document-preview
# spec. Separate from the PDF one above because the two take different paths
# through the viewer and the Word path is the one that showed nothing at all:
# no browser renders a .docx, so the pane has to fall back to the text. The
# file is written here with python-docx — the repository carries no binary
# fixture, and the table is what makes the fallback worth asserting, since a
# rate card flattened into a run of words stops being a rate for anything.
docx_path = out / "e2e-word-contract.docx"
if not docx_path.exists():
    import docx as _docx
    _d = _docx.Document()
    _d.add_heading("E2E Word Agreement", level=1)
    _d.add_paragraph("Notice period: 45 days.")
    _t = _d.add_table(rows=2, cols=2)
    _t.rows[0].cells[0].text = "Service"
    _t.rows[0].cells[1].text = "Rate"
    _t.rows[1].cells[0].text = "L2 support"
    _t.rows[1].cells[1].text = "450,000"
    _d.save(str(docx_path))

w = db.query(Contract).filter(Contract.vendor_name_raw == "E2E Word Ltd").first()
if w is None:
    w = Contract(vendor_name_raw="E2E Word Ltd", contract_service="Word document service",
                 contract_type="MSA", status=ContractStatus.PENDING_VALIDATION,
                 lifecycle_status=LifecycleStatus.ACTIVE,
                 signing_entity=SIGNING_ENTITY, department_id=dept.id,
                 po_number="PO-E2E-0002",
                 start_date=date(2026, 1, 1), end_date=date(2027, 1, 1),
                 contract_link=str(docx_path), raw_extracted={}, confidence={})
    db.add(w)
w.contract_link = str(docx_path)
w.extracted_text = extract_text(str(docx_path))
w.status = ContractStatus.PENDING_VALIDATION
w.validated_at = None
db.commit()
word_sr = w.sr_no

# A second PDF-backed pending contract, for the document-pane spec's "a PDF is
# still shown as the document itself" check. It cannot use the one above: the
# validation spec validates that one, so by the time the pane spec runs it is
# out of the queue. One describe depending on another's side effects is a test
# that passes or fails on ordering rather than on the thing it names.
pane = db.query(Contract).filter(Contract.vendor_name_raw == "E2E Pdf Pane Ltd").first()
if pane is None:
    pane = Contract(vendor_name_raw="E2E Pdf Pane Ltd", contract_service="Pane service",
                    contract_type="NDA", status=ContractStatus.PENDING_VALIDATION,
                    lifecycle_status=LifecycleStatus.ACTIVE,
                    signing_entity=SIGNING_ENTITY, department_id=dept.id,
                    po_number="PO-E2E-0003",
                    start_date=date(2026, 1, 1), end_date=date(2027, 1, 1),
                    contract_link=str(pdf_path), raw_extracted={}, confidence={},
                    extracted_text=c.extracted_text)
    db.add(pane)
pane.contract_link = str(pdf_path)
pane.status = ContractStatus.PENDING_VALIDATION
pane.validated_at = None
db.commit()
pane_sr = pane.sr_no

# Two business units on different letterheads, for the letterhead spec. Two
# rather than one because the property worth asserting in a browser is that the
# BU picks the paper — a single letterhead would pass even if the lookup were
# hard-coded. The artwork is generated here so the repository carries no
# binaries and the colours are known to the spec.
E2E_BUS = {"E2E Alpha BU": (10, 60, 120), "E2E Beta BU": (130, 25, 25)}
set_lists(db, {"business_units": sorted(E2E_BUS)})
draft_ids = {}
for name, colour in E2E_BUS.items():
    buf = io.BytesIO()
    Image.new("RGB", (1600, 280), colour).save(buf, format="PNG")
    save_image(db, name, "header", buf.getvalue())
    draft = db.query(ContractDraft).filter(ContractDraft.title == f"{name} draft").first()
    if draft is None:
        draft = ContractDraft(title=f"{name} draft", contract_type="MSA", origin="scratch")
        db.add(draft)
    draft.fields = {"location": name}
    draft.document = {"type": "doc", "content": [
        {"type": "paragraph",
         "content": [{"type": "text", "text": "This Agreement is made between the parties. " * 20}]}]}
    db.flush()
    draft_ids[name] = draft.id
db.commit()

# The three pages somebody reaches from an email, none of which needs an
# account. They are the only screens here a person outside the company sees, so
# they are seeded with fixed tokens rather than left untested: a spec cannot
# open a page it has no link to, and "no link" was why all three sat
# untranslated long after every screen on the menu had been done.
#
# The token is the whole of the identity on these pages, so these values must
# never exist anywhere but a throwaway development database. ENV=development is
# already required to reach this script.
VENDOR_TOKEN = "e2e-vendor-share-token"
ACTION_TOKEN = "e2e-contract-action-token"
APPROVAL_TOKEN = "e2e-approval-token"

share_draft = draft_ids[sorted(E2E_BUS)[0]]
share = db.query(VendorShareLink).filter(VendorShareLink.token == VENDOR_TOKEN).first()
if share is None:
    share = VendorShareLink(token=VENDOR_TOKEN, draft_id=share_draft)
    db.add(share)
share.draft_id = share_draft
share.recipient_email = "e2e-counterparty@example.com"
share.recipient_name = "E2E Counterparty"
share.access = ShareAccess.SUGGEST
share.allow_download = True
# No OTP: the code is emailed, and there is no mail server in a browser run.
share.otp_code = None
share.otp_verified = True
# Reset on every run, exactly as the pending contract above is — a spec that
# accepts the draft would otherwise make the setup single-use.
share.revoked_at = None
share.expires_at = None

action = db.query(ContractActionToken).filter(ContractActionToken.token == ACTION_TOKEN).first()
if action is None:
    action = ContractActionToken(token=ACTION_TOKEN, contract_id=sr)
    db.add(action)
action.contract_id = sr
action.used_at = None
action.decision = None
action.expires_at = None

approval = db.query(ApprovalToken).filter(ApprovalToken.token == APPROVAL_TOKEN).first()
if approval is None:
    approval = ApprovalToken(token=APPROVAL_TOKEN, draft_id=share_draft, stage_key="legal")
    db.add(approval)
approval.draft_id = share_draft
approval.stage_key = "legal"
approval.approver_email = E2E_EMAIL
approval.used_at = None
approval.decision = None
approval.expires_at = None

db.commit()
db.close()
print(json.dumps({"sr_no": sr, "pending_sr": pending_sr, "pdf": str(pdf_path),
                  "word_sr": word_sr, "docx": str(docx_path), "pane_sr": pane_sr,
                  "signing_entity": SIGNING_ENTITY,
                  "reviewers": ["e2e-reviewer-one@example.com",
                                "e2e-reviewer-two@example.com"],
                  "letterhead_drafts": draft_ids,
                  "vendor_token": VENDOR_TOKEN,
                  "action_token": ACTION_TOKEN,
                  "approval_token": APPROVAL_TOKEN,
                  "chars": len(c.extracted_text or "")}))
