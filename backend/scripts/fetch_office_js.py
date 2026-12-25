#!/usr/bin/env python3
"""Fetch Office.js for the Word add-in, so the air-gapped install has it.

An Office add-in normally loads this library from Microsoft's CDN. The
deployment this is built for cannot reach it, and the symptom of trying is a
task pane that loads and then does nothing at all: `Office.onReady` never
fires, no error is raised, and there is nothing in any log. So the library is
served by the CMS itself, and this puts it where the server expects it.

**Run it on the build machine, which has network. Not on the server.** The
result is part of the tarball, like the frontend bundle.

The library is not committed to this repository: it is Microsoft's, it is
released on their schedule rather than ours, and a vendored copy in git goes
stale silently. The licence (Microsoft Office JavaScript API Library terms)
does permit redistributing it as part of an app built against it, which is
what this is — the terms come down with the package and are written beside the
file for whoever audits the bundle.

    python -m scripts.fetch_office_js

With no network, the add-in's static endpoint answers 404 with a sentence
pointing at docs/WORD_ADDIN.md rather than serving a blank pane.
"""
from __future__ import annotations

import io
import sys
import tarfile
import urllib.request
from pathlib import Path

# Pinned. An add-in that silently moves to a new Office.js on every build is
# one whose behaviour changes without anybody choosing it.
VERSION = "1.1.110"
PACKAGE = f"https://registry.npmjs.org/@microsoft/office-js/-/office-js-{VERSION}.tgz"

DEST = Path(__file__).resolve().parent.parent / "app" / "addin_static"
WANTED = {
    "package/dist/office.js": "office.js",
    "package/LICENSE.md": "office-js-LICENSE.md",
}


def main() -> int:
    DEST.mkdir(parents=True, exist_ok=True)
    print(f"Fetching @microsoft/office-js@{VERSION}…")
    try:
        with urllib.request.urlopen(PACKAGE, timeout=120) as response:
            payload = response.read()
    except Exception as exc:  # noqa: BLE001 — the message is the whole point
        print(
            f"Could not fetch Office.js: {exc}\n\n"
            "This needs to run on a machine with network access, before the\n"
            "tarball is built. Without it the Word add-in's task pane will not\n"
            "load — everything else in the application is unaffected.",
            file=sys.stderr,
        )
        return 1

    written = []
    with tarfile.open(fileobj=io.BytesIO(payload), mode="r:gz") as archive:
        for member_name, out_name in WANTED.items():
            try:
                member = archive.extractfile(member_name)
            except KeyError:
                member = None
            if member is None:
                print(f"  {member_name} is not in the package", file=sys.stderr)
                return 1
            target = DEST / out_name
            target.write_bytes(member.read())
            written.append(target)

    for path in written:
        print(f"  wrote {path.relative_to(DEST.parent.parent)} "
              f"({path.stat().st_size:,} bytes)")
    print("\nThe task pane will now load without reaching Microsoft's CDN.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
