---
name: research-report-workflow
description: Operate the verifiable research-report engine: capture evidence, bind claims, seal a report, audit the trail.
---

# Verifiable research reports

You have a verifiable research-report engine whose reports prove every claim
against stored evidence bytes.

## Workflow

1. Register evidence with `evidence_add`:
   - an `http(s)` URL is fetched and the bytes are captured (origin verified);
   - a workspace-relative path is read from disk (origin verified);
   - inline `content` is stored verbatim and marked origin-unverified: the
     ledger proves the bytes are unchanged, not that they came from that origin.
   Evidence is content-addressed and immutable. Identical content dedupes; a
   reused id with different bytes is refused, so choose a new id instead.
2. Ask for a research deliverable, then call `research_report` with sections
   whose paragraphs cite claim ids bound to those evidence ids.
3. Every claim is re-verified against the stored snapshot bytes: each number and
   quoted span must appear verbatim. Unverified, insufficient, contradicted and
   disproven claims stay visibly marked in the sealed report — never paper over
   them, never delete the marker.
4. `ledger_query` reads bindings, provenance, integrity and verdicts back;
   `research_trail` renders the full claim → evidence → verdict trail for review.
5. After sealing, present `report.md` and `manifest.json` when a file
   presentation capability is available, so both deliverables are listed.

## Guarantees and limits

- The seal is the SHA-256 of the exact `manifest.json` bytes; it covers
  `report.md` and every manifest-listed bundled evidence file.
- A snapshot that no longer matches its content address is reported as
  `tampered`, a deleted one as `missing`; verification over it yields
  `contradicted`. Nothing is ever "repaired".
- The check is non-semantic: it proves the claimed literals exist in the
  captured bytes, not that the claim is true.
- Not available in this port: browser result cards, slash commands,
  session-event anchors, background jobs, Ed25519 signing and the model
  advisory review. Ask for a new capability rather than assuming they work.
