"""The HackerOne public GraphQL constants the MCP server needs.

Vendored from the `offensive-osint` skill's `scripts/h1_reference.py` so this
server starts on its own. That skill ships in the separately-downloaded
`01-asset-recon` pack, not in this bundle, and the server previously loaded it by
an absolute path into that skill — so it raised `ImportError` on any install
without the pack, which looks exactly like a broken server.

Only the four symbols `server.py` actually uses are kept, and they are kept byte
for byte: `REPORT_FIELDS` is a GraphQL selection set that HackerOne's own schema
chokes on when altered, and `HEADERS` carries the origin the public endpoint
expects. The other ~400 lines of that skill are an unrelated CLI.

If the skill's copy ever diverges, this one still stands alone; nothing here
imports the skill, and the skill does not import this.
"""

GRAPHQL_URL = "https://hackerone.com/graphql"

HEADERS = {
    "Content-Type": "application/json",
    "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36",
    "Origin": "https://hackerone.com",
    "Referer": "https://hackerone.com/hacktivity",
}

# HackerOne's GraphQL server crashes on named variables + substate filter + report
# fields, so queries are built as inline strings. Adding or reordering these
# fields triggers that crash rather than a query error.
REPORT_FIELDS = """... on HacktivityDocument {
  id
  severity_rating
  total_awarded_amount
  currency
  cwe
  cve_ids
  votes
  team { handle name }
  reporter { username }
  report { _id title url }
}"""


def _escape(s: str) -> str:
    """Escape a value for inline interpolation into a GraphQL string literal."""
    return s.replace("\\", "\\\\").replace('"', '\\"')
