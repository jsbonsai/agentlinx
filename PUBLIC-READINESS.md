# Public readiness checklist

Checked 2026-12-13 against 3.5.5. Nothing here was changed in git history. Going public still needs
the owner's explicit "go". Items marked **DECISION** need the owner.

## 1. Secret scan of the full history: no live secret found

- **Tool.** `gitleaks`, `trufflehog` and `detect-secrets` are not installed on this machine, and I did not run a downloaded binary against private history. I scanned with my own patterns over the full patch of every commit on every ref: `git log --all -p -U0` (234 commits, 13 MB).
- **Patterns.** PEM private key headers; `ghp_`/`gho_`/`github_pat_`/`glpat-` tokens; `npm_` tokens; AWS `AKIA`; Slack `xox*`; `sk-` and Google `AIza` keys; `password|secret|api_key|token|authorization = "<16+ chars>"` assignments; long base64-like strings; private-key, `.env`, `.pem`, `.npmrc`, `credentials` file names ever committed.
- **Result.**
  - One match: `-----BEGIN PRIVATE KEY-----\nabandoned-claim\n-----END PRIVATE KEY-----` in a test fixture (commit f251861). It is a placeholder string, not a key.
  - `"secret": "optional-shared-token"` in a docs example. Placeholder.
  - A demo join ticket in the UI demo data decodes to `{"e":"100.82.14.7:47900","f":"7A1C…","c":"demo","r":"studio"}`: demo data, but it is a Tailscale-range address; replace it with a documentation address (`192.0.2.x`) before going public.
  - No key, token, `.env`, `.pem` or `.npmrc` file was ever committed.
- **Run a second opinion before public:** `gitleaks detect --source . --log-opts="--all"` (or `trufflehog git file://. --since-commit ""`). Install it from the project's own release page and check its checksum.

## 2. LICENSE: present

`LICENSE` is MIT (Copyright 2026 alvivar; Copyright 2026 jsbonsai); `NOTICE`, `SECURITY.md`, `CONTRIBUTING.md` exist; `package.json` has `license: MIT`, `repository`, `homepage`, `bugs`. The fork's upstream (pi-link, alvivar, MIT) is credited in the README.

## 3. README quickstart on a clean machine

- **Evidence.** The VM lab boots three RAM-only Alpine VMs with no internet except the lab LAN, installs the packed tarball with npm, and walks the quickstart: `up --network lan --grant read`, the printed join line from a second machine, agents attaching by repo, messages both ways, reads, `.env` blocked, a used ticket refused. The 3.5.5 run is in `~/.cache/agentlinx-verify/rc-11/vm-lab/report.md` (39 checks).
- **Not covered.** The README says `npx -y agentlinx ...`, which fetches from npm; the package is not published, so that exact line cannot be run yet. The lab runs the same bin from the installed tarball. After the owner publishes, run the README's first two commands once on a clean machine and record it here.
- **Gap.** The lab finds no agent app on its VMs, so `connect --apply` on a machine with Claude Code, Codex or Cursor is covered by tests (`tests/regression/quickstart-truth.test.mjs`, `wo005-gaps.test.mjs`) and not by the lab.

## 4. Private hostnames, IPs and fleet names

- **Working tree: clean.** I removed fleet names from the tests and docs (`cto`, `manager-a`, `manager-b`, `team-room`, the fleet address). The remaining fleet facts live in `PRIVATE-NOTES.md`, which is git-ignored and ships beside the bundle, never in git or in the npm package (`package.json` `files` is a whitelist).
- **History: NOT clean. DECISION.** These strings exist in past commits:
  - `192.168.1.40` and `CT 100`: commit 521549d (the first `HANDOFF-LOCAL-MANAGER.md`).
  - `manager-a` / `manager-b` / `team-room`: commits 521549d, 1f1097b, 8fdc99b (tests and docs).
  - `/home/user` paths in 4 commits; a local hostname-style author email (`airj@…`, `halogen@lab.invalid`) in the author list.
  - Several docs in `docs/handoff/` and `CHANGELOG.md` mention "the owner's CTO agent" and review history. No hostnames, but internal process notes.
- **Options (pick one before going public; I did not rewrite history):**
  1. Publish the full history as is. The leak is one RFC 1918 address and agent role names; low risk.
  2. Rewrite only those files with `git filter-repo --replace-text` (a rules file mapping `192.168.1.40` to `192.0.2.10`, `manager-a` to `lead-new`, and so on), force-push, and tell everyone with a clone.
  3. Publish a squashed single-commit history. Loses authorship and the audit trail.
  Recommendation: option 2 for the six strings above, after the second secret scan.
- **Also decide:** whether `docs/handoff/`, `HANDOFF*.md`, `LEDGER.md` and `AGENT.md` belong in the public repo. They are not in the npm package.

## 5. Other checks before "go"

- [ ] Owner's npm passkey added; `~/.cache/agentlinx-verify/rc-6/publish.sh` is the model for publishing.
- [ ] GitHub token from the owner; repo visibility change is the owner's click.
- [ ] Second secret scan (section 1) is clean.
- [ ] History decision (section 4) made and done.
- [ ] Demo ticket address replaced (section 1).
- [ ] Security reviewer has re-reviewed the file relay, or the relay is left off and documented as such (it is off by default).
- [ ] `npm run ci`, `npm run smoke`, VM lab and real-apps on the exact tarball (section 3 of `HANDOFF-LOCAL-MANAGER.md`).
- [ ] The homepage (`site/`) rebuilt if its text changed: `npm run build:site`.

## 6. Making the release bundle (what the owner receives)

```
cd <repo>
SHA=$(git rev-parse --short HEAD)
git bundle create ../agentlinx-$SHA.bundle --all
cp ~/.cache/agentlinx-verify/rc-11/tarball/agentlinx-3.5.5.tgz ..
(cd .. && sha256sum agentlinx-3.5.5.tgz agentlinx-$SHA.bundle > SHA256SUMS && zip agentlinx-$SHA-release.zip agentlinx-$SHA.bundle agentlinx-3.5.5.tgz SHA256SUMS agentlinx/PRIVATE-NOTES.md)
```

To use it: `git clone agentlinx-<sha>.bundle agentlinx`, then `git checkout fix/peer-status-and-receipts`, then `sha256sum -c SHA256SUMS`.


## History rewrite (CIO, 2026-12-13)
Done with `git filter-repo --replace-text` before going public: real LAN/tailnet addresses, the hub container id, fleet seat names and a home path were replaced with documentation examples across all branches, and local-hostname author emails were mapped to the GitHub noreply address. Commit ids changed; old clones must re-clone. Re-scanned with gitleaks and trufflehog afterwards.
