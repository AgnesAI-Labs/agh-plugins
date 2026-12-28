# Workbench market acceptance

Check every item before a submission; any gap is a rejection.

## Package and license

- Name, version and license match the submission listing, and the license is an allowed SPDX identifier;
- `exports`, `engines` and `agnes.plugins` match the repository contents and activate after install;
- No host-private protocol fields, hardcoded secrets or leftover third-party branding.

## Behaviour

- Tool parameters, results and failure text are readable, and failures never escape as uncaught exceptions;
- When the host does not approve a native UI, tools and state access still work;
- Documentation states data locations, external services and required configuration, and promises nothing unimplemented.

## Submission

- Only pull request links in the market repository are accepted for status lookup; after merge, bump the entry version and resubmit.
- Install, enable and uninstall stay with the host; never ask users to edit their profile by hand.
