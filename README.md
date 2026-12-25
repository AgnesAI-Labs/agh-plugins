# agh-research-report

Verifiable research-report engine for AGH. Reports prove every claim against
stored evidence bytes: a content-addressed evidence ledger, byte-level claim
verification, and tamper-evident sealed report directories.

## Surfaces

| Surface | Name | What it does |
|---|---|---|
| tool | `evidence_add` | Register one immutable evidence snapshot: fetch an http(s) URL, read a workspace-relative file, or store inline text. |
| tool | `research_report` | Re-verify every claim against the stored bytes and seal `report.md` + `manifest.json`. |
| tool | `ledger_query` | Read evidence provenance, integrity state and the latest verdict per claim. |
| tool | `research_trail` | Render the claim → evidence → verdict trail as markdown. |
| skill | `research-report-workflow` | Operating procedure for the workflow above. |

## Ledger layout

Under the ledger root (`AGH_RESEARCH_REPORT_LEDGER_ROOT`, default
`.research-ledger` in the working directory):

- `objects/<sha256>` — immutable text snapshots;
- `blobs/<sha256>` — preserved original source bytes;
- `index.jsonl` — evidence registrations (append-only);
- `claims.jsonl` — claim registrations (append-only);
- `verdicts.jsonl` — verdicts, latest line per claim wins;
- `disproofs.jsonl` — negative knowledge keyed by claim text hash.

Every content read recomputes the SHA-256 of the stored object. A mismatch is
reported as `tampered`, a deleted object as `missing`; neither is repaired.

## Sealing

`research_report` renders `report.md`, writes any bundled evidence under
`evidence/<sha256>`, then writes `manifest.json` listing the report hash, every
evidence hash, the claims and the verdicts. The seal is the SHA-256 of the exact
manifest bytes, so re-hashing a sealed directory reproduces it.

Claims are verified byte-level: each number and quoted span in the claim text
must be locatable verbatim in the bound snapshots. A number whose left-context
label is followed by a different value makes the claim `disproven`. The check
proves the literals exist in the captured bytes, nothing more. Unverified,
insufficient, contradicted and disproven claims keep a visible marker in the
report body and appear in Appendix A.

## Configuration

All values are optional environment settings read at mount:

| Variable | Default | Meaning |
|---|---|---|
| `AGH_RESEARCH_REPORT_LEDGER_ROOT` | `.research-ledger` | Evidence ledger directory. |
| `AGH_RESEARCH_REPORT_REPORT_ROOT` | `research-reports` | Sealed report root. |
| `AGH_RESEARCH_REPORT_WORKSPACE_ROOT` | process working directory | Root for workspace-relative evidence paths; escapes are refused. |
| `AGH_RESEARCH_REPORT_MAX_EVIDENCE_BYTES` | `2097152` | Byte cap for one snapshot. |
| `AGH_RESEARCH_REPORT_MAX_EVIDENCE_PER_REPORT` | `200` | Cap on claims per report. |
| `AGH_RESEARCH_REPORT_FETCH_TIMEOUT_MS` | `20000` | Deadline for one URL capture. |
| `AGH_RESEARCH_REPORT_INCLUDE_EVIDENCE` | `bound` | `bound` bundles evidence in the report directory; `none` keeps hashes only. |

## Not reproduced

These upstream surfaces are host-side and have no AGH equivalent here, so they
are omitted rather than faked: the browser result card, the slash-command
palette, session-event anchors (`sessionRef`), background assembly jobs, Ed25519
manifest signing, and the optional model advisory review. Evidence capture is
restricted to `http(s)` URLs and files inside the workspace root; local and
private network addresses are refused.

## License

Apache-2.0.
