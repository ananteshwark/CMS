"""Excel exports in the organization's contract register format."""
import io

from openpyxl import Workbook
from openpyxl.styles import Font

REGISTER_COLUMNS = [
    "Sr No",
    "Signing Entity",
    "Vendor",
    "Vendor Address",
    "Start Date",
    "End Date",
    "Contract Tenure",
    "Department",
    "PO Number",
    "Contract Value",
    "IKS Signing Authority",
    "Vendor Signing Authority",
    "Contract Service",
    "Service Summary",
    "Payment Term",
    "Notice Period",
    "Contract Link",
]


def contracts_to_register_xlsx(contracts, title: str = "Contract Register") -> bytes:
    wb = Workbook()
    ws = wb.active
    ws.title = title[:31]
    ws.append(REGISTER_COLUMNS)
    for cell in ws[1]:
        cell.font = Font(bold=True)

    for c in contracts:
        ws.append([
            c.sr_no,
            c.signing_entity,
            c.vendor.name if c.vendor else c.vendor_name_raw,
            c.vendor_address,
            c.start_date.isoformat() if c.start_date else None,
            c.end_date.isoformat() if c.end_date else None,
            c.contract_tenure,
            c.department.name if c.department else None,
            c.po_number,
            float(c.contract_value) if c.contract_value is not None else None,
            c.iks_signing_authority,
            c.vendor_signing_authority,
            c.contract_service,
            c.service_summary,
            c.payment_term,
            c.notice_period,
            c.contract_link,
        ])

    for idx, _ in enumerate(REGISTER_COLUMNS, start=1):
        ws.column_dimensions[ws.cell(row=1, column=idx).column_letter].width = 22

    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()
