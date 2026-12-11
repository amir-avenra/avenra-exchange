#!/usr/bin/env python3
"""Push the v3.5 tree with the avatar fixes ported in
(~/workspace/exchange-v35-port) to amir-avenra/avenra-exchange as ONE
commit on top of 6d5a06e, via the Git Trees API.

Unlike the earlier batch scripts, this pushes the FULL tree, not a
subset: the parent (6d5a06e) does not contain the v3.4/v3.5 work, so a
partial push would lose it. The only binary file (public/fonts/
inter-var.woff2) goes through the Blobs API with base64.

Run once. If it times out waiting for approval, check the ref first
(GET /repos/.../git/ref/heads/main) before re-running: if the head already
moved, do NOT re-run.
"""
import base64
import importlib.util
import json
import os
import sys

SPEC = importlib.util.spec_from_file_location(
    "gh", "/home/hatch/workspace/custom-connectors/custom.github/bin/gh.py"
)
gh = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(gh)

REPO = "amir-avenra/avenra-exchange"
BASE = "6d5a06ea1d615aa4bb3e5fe51d7870530ad9ff57"
ROOT = "/home/hatch/workspace/exchange-v35-port"

# Never pushed: runtime data, dependencies, analysis notes.
EXCLUDE_DIRS = {"data", "node_modules", ".git"}
EXCLUDE_FILES = {"ANALYSIS.md", "ANALYSIS-MUSE.md", "PORT_REPORT.md"}

MESSAGE = """Exchange v3.5: Persian/RTL + price alerts + Telegram notices, with avatar fixes ported

- v3.5 features (from the other AI, built on f1d46c2): full Persian mode
  (Profile -> Language, i18n-fa.js dictionary, RTL layout with prices /
  charts / order book staying LTR, Jalali dates with Latin digits),
  user price alerts (bell in the pair header, max 10, one-shot, Telegram
  DM), Telegram notices to the user (limit fill, TP/SL, liquidation, liq
  warning; 4 switches in Profile), server favorites (max 40), plain-
  language order confirmations, balance count-up animation. Schema adds
  user_prefs + price_alerts + user_prefs.lang (idempotent; must be applied
  manually on VPS Postgres — redeploy.sh never touches the DB).
- Avatar fixes ported from 41a480e + 6d5a06e (they were missing in the
  incoming v3.5, which was based on f1d46c2): avatar disk cache
  (src/avatars.js, one small file per user under data/avatars/, served
  same-origin at /avatars/<tgid>.jpg with a 1-day browser cache, GET
  /api/avatar returns {url}); circle fit (.avatar-btn padding: 0 +
  flex: none, photo fills the circle edge to edge); CSP allows all
  Telegram photo hosts (t.me, telegram.org, *.telegram.org,
  cdn-telegram.org, *.cdn-telegram.org); gear badge only on the header
  avatar; avatar race fix (shared in-flight request), 20s retry (max 2),
  pre-warm at init; allowServerFallback bug fixed. Share-card photos
  stay in-memory-only, never written to disk.
- Tests: 42/42 (41 v3.5 tests + the 2 ported disk-cache avatar tests,
  replacing the old data-URL avatar test).
"""


def collect_files():
    out = []
    for dirpath, dirnames, filenames in os.walk(ROOT):
        dirnames[:] = [d for d in dirnames if d not in EXCLUDE_DIRS]
        for name in filenames:
            if name in EXCLUDE_FILES:
                continue
            full = os.path.join(dirpath, name)
            out.append(os.path.relpath(full, ROOT))
    return sorted(out)


def main():
    files = collect_files()
    print(f"files to push: {len(files)}")
    missing = [f for f in files if not os.path.isfile(os.path.join(ROOT, f))]
    if missing:
        print("MISSING FILES:", missing)
        sys.exit(2)

    status, ref = gh.call("GET", f"/repos/{REPO}/git/ref/heads/main")
    assert status == 200, (status, ref)
    head = ref["object"]["sha"]
    print("current head:", head)
    if head != BASE:
        print("ABORT: head moved (expected base 6d5a06e). Inspect before re-running.")
        sys.exit(3)

    status, commit = gh.call("GET", f"/repos/{REPO}/git/commits/{BASE}")
    assert status == 200, (status, commit)
    tree_sha = commit["tree"]["sha"]

    tree = []
    for rel in files:
        with open(os.path.join(ROOT, rel), "rb") as f:
            raw = f.read()
        try:
            content = raw.decode("utf-8")
        except UnicodeDecodeError:
            # Binary file: create a blob via the Blobs API, reference by sha.
            b64 = base64.b64encode(raw).decode("ascii")
            status, blob = gh.call(
                "POST", f"/repos/{REPO}/git/blobs",
                {"content": b64, "encoding": "base64"},
            )
            assert status in (200, 201), (status, blob)
            tree.append({"path": rel, "mode": "100644", "type": "blob", "sha": blob["sha"]})
            print(f"  blob (binary): {rel}")
            continue
        tree.append({"path": rel, "mode": "100644", "type": "blob", "content": content})
    print(f"building tree with {len(tree)} entries (base {tree_sha[:7]})...")

    status, out = gh.call(
        "POST", f"/repos/{REPO}/git/trees", {"base_tree": tree_sha, "tree": tree}
    )
    assert status in (200, 201), (status, out)
    new_tree = out["sha"]
    print("new tree:", new_tree)

    status, out = gh.call(
        "POST",
        f"/repos/{REPO}/git/commits",
        {"message": MESSAGE, "tree": new_tree, "parents": [BASE]},
    )
    assert status in (200, 201), (status, out)
    new_commit = out["sha"]
    print("new commit:", new_commit)

    status, out = gh.call(
        "PATCH",
        f"/repos/{REPO}/git/refs/heads/main",
        {"sha": new_commit, "force": False},
    )
    assert status == 200, (status, out)
    print(json.dumps({"pushed_head": new_commit, "files": len(files)}))


if __name__ == "__main__":
    main()
