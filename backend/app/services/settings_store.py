"""DB-backed runtime settings (admin-editable), overriding env defaults.

Secret values (API key, SMTP password) are write-only through the API: GET
returns a mask and PUT ignores the mask sentinel, so secrets never round-trip
to the frontend.
"""
from sqlalchemy.orm import Session

from ..config import settings
from ..models import AppSetting

MASK = "********"
SECRET_KEYS = {
    "anthropic_api_key", "openai_api_key", "gemini_api_key", "custom_api_key",
    "smtp_password", "gdrive_credentials_json",
    "slack_webhook_url", "teams_webhook_url",
    "event_webhook_url", "event_webhook_secret",
    "docusign_private_key", "docusign_webhook_secret",
    "dsc_certificate_b64", "dsc_certificate_password", "dsc_token_pin",
    "mailbox_password",
    "oidc_client_secret",
    "directory_bind_password",
}

# Internal runtime state stored in AppSetting but NOT admin-editable — kept out
# of the settings API surface (never returned by all_settings, so it is never
# echoed back on save and can't trip the "unknown setting" guard).
INTERNAL_KEYS = {
    "app_build_number", "app_build_commit", "app_build_date",
    # Clause intelligence: managed via dedicated /clauses endpoints, not the
    # general settings form.
    "clause_taxonomy", "clause_learned_ids",
    # Role-based page access: managed via /settings/page-access, not the form.
    "page_access",
    # Admin pick lists: managed via /settings/master-lists, not the form.
    "master_currencies", "master_business_units",
    # Snapshot of ingestion switches before a "pause all" (internal state).
    "ingestion_prepause",
    # Where the brand logo and its favicon rendition are on disk, and a version
    # bumped on every replacement. Written by the upload endpoint, never typed
    # into the settings form.
    "brand_logo_file", "brand_favicon_file", "brand_logo_version",
    # Result of the last directory sync (R9), written by the run itself.
    "directory_last_sync",
}

DEFAULTS = {
    # One folder per line; every folder is watched recursively
    "watch_roots": settings.WATCH_ROOT,
    "watch_enabled": str(settings.WATCH_ENABLED).lower(),
    # Master switch for AI extraction. When "false", queued files wait (are not
    # extracted) until it is turned back on — nothing is lost.
    "extraction_enabled": "true",
    # Only put executed contracts into the register. A file with no evidence of
    # a signature is archived instead of extracted — it stays in the ingestion
    # log and can be processed anyway from there, so nothing is lost and no
    # tokens are spent on an unsigned draft.
    "require_signed_documents": "true",
    # Roles that see every contract regardless of its confidentiality class
    # (R1), on top of SUPER_ADMIN and ADMIN which always do. LEGAL by default:
    # a legal team that cannot read the sensitive contracts cannot advise on
    # them. Comma-separated role names; unknown names are ignored, so a typo
    # narrows access rather than widening it.
    "confidentiality_bypass_roles": "LEGAL",
    # Roles whose members must hold a second factor (R3). Empty by default, so
    # switching the feature on never locks an organisation out of its own
    # system; an administrator turns it on for the roles that need it. Users in
    # these roles are prompted to enrol, not refused at the door.
    "mfa_required_roles": "",
    # Auto-create renewal drafts N days before a validated contract expires.
    "auto_renewal_enabled": "false",
    "auto_renewal_lead_days": "60",
    "file_stability_seconds": str(settings.FILE_STABILITY_SECONDS),
    "supported_extensions": ",".join(settings.SUPPORTED_EXTENSIONS),
    "reminder_run_time": settings.REMINDER_RUN_TIME,
    # Expiry reminders normally cover validated contracts only, on the grounds
    # that nobody has confirmed an unvalidated contract's end date. Turning this
    # on also reminds for contracts still awaiting validation, so a real expiry
    # is not missed just because the record has not been checked yet. Rejected
    # and archived contracts are never reminded about either way.
    "reminders_include_unvalidated": "false",
    # Attach the contract document to expiry reminders. On by default because a
    # reminder to act on a contract is more useful with the contract in hand;
    # turn it off where contract documents must not travel by email.
    "reminder_attach_document": "true",
    # Ceiling on the attached file, in MB. A property of the mail relay, not of
    # this app — most refuse messages over 10-25 MB, and base64 adds a third.
    "reminder_attach_max_mb": "10",
    "confidence_threshold": str(settings.CONFIDENCE_THRESHOLD),
    # Suggested contract-type vocabulary (comma/newline separated) for the
    # type dropdown; contracts may still hold any value.
    "contract_types": "NDA, MSA, SOW, Service Agreement, Purchase Order, Lease, "
    "License, Amendment, Renewal",
    # When a department's rule mapping changes: 'existing_and_new' | 'new_only'
    "rule_change_scope": "existing_and_new",
    # AI extraction provider: 'claude' | 'openai' | 'gemini' | 'custom'
    "extraction_provider": "claude",
    # Optional second extractor: a different provider used on demand (Retry with
    # 2nd AI) when the primary extraction came out poorly. Reuses that provider's
    # key/model configured below.
    "secondary_extraction_enabled": "false",
    "secondary_extraction_provider": "openai",
    # Claude API — empty means "use the ANTHROPIC_API_KEY environment variable"
    "anthropic_api_key": "",
    "claude_model": settings.CLAUDE_MODEL,
    # OpenAI (ChatGPT) API
    "openai_api_key": "",
    "openai_model": "gpt-4o",
    # Google Gemini API
    "gemini_api_key": "",
    "gemini_model": "gemini-2.5-pro",
    # Custom / self-hosted OpenAI-compatible LLM (vLLM, Ollama, LM Studio,
    # LocalAI, text-generation-inference, …). Base URL points at the server's
    # OpenAI-compatible endpoint, e.g. http://localhost:8000/v1
    "custom_api_base": "",
    "custom_api_key": "",   # optional — many local servers accept any token
    "custom_model": "",     # model name the endpoint serves
    # Names (and variants) that identify OUR organization as the signing entity,
    # never the vendor. Comma- or newline-separated; injected into the prompt.
    "organization_entities": "Inventurus, TruBridge, Arai, WWMG, Western Washington",
    # Email / SMTP
    "smtp_host": settings.SMTP_HOST,
    "smtp_port": str(settings.SMTP_PORT),
    "smtp_user": settings.SMTP_USER,
    "smtp_password": "",
    "smtp_from": settings.SMTP_FROM,
    "smtp_tls": str(settings.SMTP_TLS).lower(),
    "email_dry_run": str(settings.EMAIL_DRY_RUN).lower(),
    # Chat notifications (incoming webhooks; URLs contain secret tokens)
    "slack_webhook_url": "",
    "teams_webhook_url": "",
    # Also post the scheduled digest summary to configured chat channels
    "digest_chat_enabled": "false",
    # Outbound contract-event webhooks
    "event_webhook_enabled": "false",
    "event_webhook_url": "",              # POST target (write-only secret)
    "event_webhook_secret": "",           # HMAC-SHA256 signing secret (optional)
    "event_webhook_events": "",           # blank = all; else comma list of event types
    # Scheduled summary ("digest") email
    "digest_enabled": "false",
    "digest_frequency": "daily",       # 'daily' | 'weekly'
    "digest_day_of_week": "0",         # weekly only: 0=Mon … 6=Sun
    "digest_time": "08:00",            # HH:MM in the app timezone
    "digest_recipients": "",           # blank = all active admins
    # Extraction-failure alerts
    "failure_alerts_enabled": "true",
    "failure_alert_emails": "",       # blank = all active admins
    "failure_alert_webhook": "",      # optional URL to POST failure events
    # Google Sign-In for app users (client ID is public — not a secret)
    "google_auth_enabled": "false",
    "google_client_id": settings.GOOGLE_CLIENT_ID,
    "google_allowed_domain": "",       # e.g. "example.com" restricts sign-in
    "google_auto_provision": "false",  # create unknown users (requires allowed_domain)
    "google_default_role": "VIEWER",   # role for auto-provisioned users
    # Google Drive monitoring (second ingestion source)
    "gdrive_enabled": "false",
    "gdrive_folder_ids": "",              # one Drive folder id per line
    "gdrive_credentials_json": "",        # service-account JSON (write-only secret)
    "gdrive_poll_seconds": "300",
    "gdrive_staging_dir": settings.GDRIVE_STAGING,
    # Mailbox ingestion (R6). Executed contracts arrive as email attachments
    # almost everywhere, and somebody was saving them to a folder by hand.
    "mailbox_enabled": "false",
    "mailbox_host": "",
    "mailbox_port": "993",
    "mailbox_ssl": "true",
    "mailbox_starttls": "false",
    "mailbox_username": "",
    "mailbox_password": "",                # write-only secret
    "mailbox_folder": "INBOX",
    "mailbox_poll_seconds": "300",
    "mailbox_staging_dir": "./mail_staging",
    # Who may deposit contracts by email. Blank accepts anyone who knows the
    # address, which is an open door onto the extraction pipeline; an entry is
    # a full address or a domain written as @example.com.
    "mailbox_allowed_senders": "",
    "mailbox_max_attachment_mb": "25",
    # E-signature (Module E). Provider: 'mock' (default) | 'docusign'.
    "esign_provider": "mock",
    "docusign_base_url": "https://demo.docusign.net",
    "docusign_oauth_host": "account-d.docusign.com",
    "docusign_account_id": "",
    "docusign_integration_key": "",
    "docusign_user_id": "",
    "docusign_private_key": "",           # RSA private key (write-only secret)
    "docusign_webhook_secret": "",        # optional HMAC for DocuSign Connect
    # Digital Signature Certificate signing (R2) — the offline path, and the
    # form the IT Act 2000 recognises. 'server' signs here with the
    # organisation's own certificate; 'token' leaves signing to the person
    # holding the USB token and verifies what they upload.
    "dsc_mode": "server",
    "dsc_certificate_b64": "",            # the .pfx, base64 (write-only secret)
    "dsc_certificate_password": "",       # its passphrase (write-only secret)
    "dsc_pkcs11_module": "",              # e.g. /usr/lib/libeToken.so
    "dsc_token_pin": "",                  # write-only secret
    "dsc_token_label": "",
    # Password policy (see services/password_policy.py). The minimum cannot be
    # configured below the 8 the system shipped with; the composition rules are
    # off because they mostly teach people to write Password1!, and exist for
    # organisations required to have them. Rotation is deliberately not here.
    "password_min_length": "8",
    "password_require_lower": "false",
    "password_require_upper": "false",
    "password_require_digit": "false",
    "password_require_symbol": "false",
    # On by default: refusing "password" and somebody's own name catches more
    # real weakness than every composition rule together, and cannot lock
    # anybody out — it applies when a password is set, never when one is used.
    "password_block_common": "true",
    "password_block_reuse": "true",
    # Approval gates (Module F): require Legal sign-off, and Finance sign-off
    # above a contract-value threshold, before sending for signature.
    "approval_require_legal": "false",
    "approval_value_threshold": "0",      # 0 = no finance gate
    # Configurable multi-stage approval policy (JSON list of stages). Empty = use
    # the legacy legal/finance gates above. Each stage:
    #   {key,name,approver_role,order,condition:{type,value},sla_days}
    # condition.type ∈ always | value_gte | contract_type | department.
    "approval_policy": "",
    # Separation of duties on approvals: off | author | strict.
    #   author — whoever created the draft may not decide its gates
    #   strict — nor may anybody who edited it, inserted a clause, accepted a
    #            redline, finalised it or asked for the approvals
    # Administrators are not exempt: exempting them would leave the rule true of
    # everybody except the person most able to raise and clear a contract alone.
    # Ships off so an upgrade cannot strand drafts nobody present may clear.
    "approval_separation": "off",
    # Require the approval gates to be satisfied before a draft may be shared
    # externally (not only before signature).
    "require_approval_before_share": "false",
    # Require an internal reviewer's explicit sign-off before sharing with a vendor.
    # Legacy: internal review is advisory by design and this key gates nothing.
    # Kept so saved values still load; the admin control that offered it has been
    # removed rather than left promising a gate that does not exist.
    "require_internal_review_before_share": "false",
    # Use the configured AI model (extraction_provider) for the authoring
    # module's AI features: gap analysis, clause-difference summaries and
    # change-risk commentary. Falls back to the deterministic engine when off or
    # unavailable.
    "clause_ai_enabled": "true",
    # Automatically feed a contract's clauses into the library when it is
    # validated, so the library grows without a manual "Learn" run.
    "clause_autolearn": "true",
    # Authoring register fields that only Legal/Admin may edit (comma-separated
    # field keys, e.g. "contract_value,payment_term"). Blank = no restriction.
    "restricted_authoring_fields": "",
    # Contract register fields that only Legal/Admin may edit (comma-separated
    # field keys, e.g. "contract_value,savings_amount"). Blank = no restriction (G16).
    "restricted_contract_fields": "",
    # Base currency for portfolio-value normalization (G15). FX rates are entered
    # by an admin (offline); each rate says how many base units one unit is worth.
    "base_currency": "INR",
    # Obligation reminders (F4/F2): days before the due date to notify the owner.
    # Blank disables. Overdue obligations are chased once, then escalated.
    # Retrieval (G1). "concept" is the offline default: contract wording is
    # mapped onto canonical concepts so paraphrases match. "hashing" is the
    # legacy character-n-gram vector. "sentence_transformers" uses a real
    # encoder when the dependency and model are present on the host.
    "embedding_provider": "concept",
    "embedding_model": "all-MiniLM-L6-v2",
    # Weight of the vector signal when fused with keyword search (0-1).
    "hybrid_vector_weight": "0.6",
    "obligation_reminders_enabled": "true",
    "obligation_reminder_offsets": "14,7,1",
    "obligation_escalate_after_days": "7",
    # Per-feature prompt and model overrides (I3) are added below, one pair per
    # AI feature, so an admin can retune or re-route a single feature — and roll
    # it back — without a deploy.
    # On-prem SSO via generic OIDC (G11). Points at an internal IdP (Keycloak/
    # ADFS/Entra internal). Local password login always remains available.
    "oidc_enabled": "false",
    "oidc_button_label": "Sign in with SSO",
    "oidc_client_id": "",
    "oidc_client_secret": "",             # write-only secret (masked on read)
    "oidc_authorization_endpoint": "",
    "oidc_token_endpoint": "",
    "oidc_userinfo_endpoint": "",
    "oidc_redirect_uri": "",
    "oidc_scopes": "openid email profile",
    "oidc_allowed_domain": "",           # optional email-domain allowlist
    "oidc_auto_provision": "false",      # create unknown users on first login
    "oidc_default_role": "VIEWER",
    # Directory sync and deprovisioning (R9). Accounts were created by three
    # routes and removed by none, so a leaver kept working access until somebody
    # remembered. These point at the internal LDAP/AD the organisation already
    # runs; nothing here reaches the internet.
    "directory_enabled": "false",
    "directory_server_uri": "",           # ldaps://dc01.internal:636
    "directory_bind_dn": "",              # read-only service account
    "directory_bind_password": "",        # write-only secret (masked on read)
    "directory_base_dn": "",              # OU=Staff,DC=example,DC=com
    "directory_user_filter": "(&(objectClass=user)(objectCategory=person))",
    "directory_attr_email": "mail",
    "directory_attr_name": "displayName",
    "directory_attr_department": "department",
    "directory_attr_groups": "memberOf",
    # group DN → CMS role, as JSON. First match wins, read in listed order.
    "directory_group_map": "[]",
    "directory_default_role": "VIEWER",
    # Accounts the directory no longer lists: "disable" closes them, "report"
    # only names them. Never "delete" — a user is referenced by the contracts
    # they validated and by every audit row they wrote.
    "directory_deprovision": "disable",
    # A run that would close more than this share of the governed accounts stops
    # and asks. A wrong base DN otherwise locks everybody out of a box with no
    # password reset and no network. 0 turns the guard off.
    "directory_max_disable_percent": "20",
    "directory_sync_enabled": "false",    # nightly run
    "directory_sync_time": "02:30",
    # What this deployment calls itself. Empty means "use the application's own
    # name", which is translated; anything set here is a brand, so it is shown
    # verbatim in every language. The short name is what the sidebar has room
    # for, and falls back to the full one when it is left blank.
    "brand_name": "",
    "brand_short_name": "",
}

# Per-feature prompt/model override keys (I3). Registered here so the settings
# API accepts them; blank means "use the built-in prompt / the global model".
for _feature in ("summary", "obligations", "ask", "ask_one",
                 "negotiation_reply", "intake"):
    DEFAULTS[f"prompt_{_feature}"] = ""
    DEFAULTS[f"model_{_feature}"] = ""
del _feature


def get_setting(db: Session, key: str) -> str:
    row = db.get(AppSetting, key)
    if row is not None:
        return row.value
    return DEFAULTS.get(key, "")


def set_setting(db: Session, key: str, value: str) -> None:
    row = db.get(AppSetting, key)
    if row is None:
        db.add(AppSetting(key=key, value=value))
    else:
        row.value = value


def all_settings(db: Session, mask_secrets: bool = True) -> dict:
    result = dict(DEFAULTS)
    for row in db.query(AppSetting).all():
        if row.key in INTERNAL_KEYS:
            continue  # internal runtime state — not part of the settings surface
        result[row.key] = row.value
    if mask_secrets:
        for key in SECRET_KEYS:
            result[key] = MASK if result.get(key) else ""
    return result


def get_watch_roots(db: Session) -> list[str]:
    raw = get_setting(db, "watch_roots")
    return [line.strip() for line in raw.replace(",", "\n").splitlines() if line.strip()]
