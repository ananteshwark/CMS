# Word add-in

A task pane inside Word that searches the clause library and drops approved
language into the document at the cursor, and can insert a draft from the
register. It talks to this CMS and nothing else.

## What has been tested, and what has not

**Not tested in Word.** There is no copy of Word in the environment this was
built in, so nothing below the line "Word loads the pane" has been exercised
against the real host. The manifest is checked for shape, the pairing exchange
and every endpoint are covered by `backend/tests/test_word_addin.py`, and the
pairing flow has been driven end to end in a browser. The parts that depend on
Word — `Office.onReady` firing, `Word.run`, inserting a paragraph at the
selection — are unverified.

Treat the first install as a test. If the pane is blank, read
[When the pane is blank](#when-the-pane-is-blank), which lists the three
things that cause it.

## Why it is not in the Office Store

This system is not on the internet. There is no Store, and centralised
deployment through the Microsoft 365 admin centre needs a tenant this install
cannot reach. The supported offline route is a **shared folder catalog**: the
manifest goes on a file share, Word is told to trust that share, and the
add-in appears under *My Add-ins*.

## Installing it

**Once per server, at build time** — on a machine with network access, before
the tarball is built:

```bash
cd backend
python -m scripts.fetch_office_js
```

That puts Office.js next to the task pane. An add-in normally loads it from
Microsoft's CDN, which this deployment cannot reach; the symptom of trying is
a pane that loads and then does nothing at all, with nothing in any log. The
library is Microsoft's and its licence comes down beside it; it is not
committed to this repository.

**Once per network:**

1. Open `https://<your-cms>/api/addin/manifest.xml` and save it. It is
   generated with this install's own address in it, so download it from the
   server people will actually use — a manifest carrying the wrong hostname
   is the commonest reason a sideloaded add-in shows a blank pane.
2. Put the file in a folder on a file share everybody can read, e.g.
   `\\fileserver\office-addins\`.
3. In Word: **File → Options → Trust Center → Trust Center Settings →
   Trusted Add-in Catalogs**. Paste the folder path (`\\fileserver\office-addins\`,
   not the file), press **Add catalog**, tick **Show in Menu**, and restart
   Word.

**Once per person:**

4. In Word: **Insert → My Add-ins → Shared Folder → Contract Management
   System**.
5. In the CMS, go to **My account → Word add-in** and choose **Pair Word**.
6. Type the six characters into the pane.

## How pairing works, and why it works that way

The pane runs in a webview that does not share the browser's cookies, so it
cannot ride the signed-in session and needs a credential of its own.

Asking somebody to type their CMS password into a pane inside Word teaches
exactly the habit that phishing depends on, so the exchange goes the other
way: the person signs in normally, the CMS shows a six-character code, and the
pane takes it. The code lasts ten minutes, can be used once, and is stored
hashed. Asking for a new one retires the old one, so there is never more than
one live code to confuse.

What the pane gets back is its own credential, which:

- **acts as that person** and sees exactly what they see — it is not an
  organisation-level API token, and one person's Word cannot read another
  person's contracts;
- **is listed per device** under My account, with when it was last used, so
  "which of these three is my old laptop" has an answer;
- **stops immediately when revoked**, and when the person is deactivated —
  deprovisioning has to reach every credential somebody holds, not only their
  browser session.

Disconnecting from the pane itself only forgets the credential locally.
Revoking it for real is done from My account, which is the page somebody
reaches when their laptop has gone missing.

## What the pane can do

- Search the clause library, approved wording first. Unapproved variants are
  shown but ranked below, and the playbook tier is on the chip — the point of
  a playbook is that the standard wording is the easy one to reach.
- Insert a clause at the cursor.
- List drafts and insert one into the open document, rendered with its field
  values filled in rather than as `{vendor}` placeholders.

It deliberately does **not** write back to the register. Sending edits back is
the obvious next step and the right shape for it already exists: the authoring
API accepts a redlined `.docx` and turns tracked changes into proposals for
the redline review, rather than overwriting a draft. Wiring the pane to that
is a further piece of work, and doing it badly — a silent overwrite of a
draft somebody else is editing — is worse than not doing it.

## When the pane is blank

Three things cause this, in order of likelihood:

1. **Office.js is missing.** `https://<your-cms>/api/addin/office.js` should
   return JavaScript. If it answers 404 with a sentence pointing here, the
   build step above was not run.
2. **The manifest has the wrong hostname.** Open the saved `.xml` and check
   that `<SourceLocation>` names the server Word can actually reach. Download
   it again from the right one.
3. **TLS.** Word will not load a pane over a certificate it does not trust,
   and it says nothing about why. The CMS's certificate has to be trusted on
   the machine running Word — see [`DEPLOYMENT.md`](DEPLOYMENT.md).

After changing any of these, remove the add-in from *My Add-ins* and insert it
again; Word caches the manifest.

## Changing the add-in

`backend/app/addin_static/` holds the pane: `taskpane.html`, `taskpane.js`,
`taskpane.css`. Plain files, no build step — they are served by the same
process that serves the API, so a change to the pane does not mean rebuilding
the frontend bundle.

Four properties of the pane are enforced by tests, because each fails quietly:

| Property | Why |
| --- | --- |
| It never writes `innerHTML` | Clause text is whatever was learned from a real contract, and the pane has the document open. |
| Office.js is loaded from this server | A CDN reference in an air-gapped install is a blank pane and nothing in the log. |
| It sends `X-CMS-Addin-Token` | FastAPI derives the header name from a parameter name; the two can drift apart silently. |
| It drops the credential on a 401 | Otherwise a revoked pane keeps failing every action with no way back to the pairing screen. |

The add-in's `Id` in the manifest must not change. Changing it makes every
already-installed copy a different add-in, which means visiting every machine
again — there is a test that says so.
