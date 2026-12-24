# Security Policy

## Reporting a vulnerability

Please report suspected vulnerabilities privately — do not open a public issue.

- Use GitHub's [private vulnerability reporting](https://github.com/David-innov8/FlowLens/security/advisories/new) for this repository, or
- Email the maintainer listed in `package.json` (`publisher: frenzy`).

Include what you did, what happened, what you expected, and the FlowLens version
(`FlowLens: Show Log` prints it, or see the Extensions view). We aim to acknowledge
reports within 3 working days and to ship a fix for confirmed Critical/High issues
as a patch release.

## Supported versions

Only the latest published release receives security fixes.

## What FlowLens is trusted with

FlowLens records the traffic of apps you run locally, so it deliberately handles
sensitive data. The threat model and the controls already in place are documented in
[`SECURITY.md`](../SECURITY.md). In short:

- The OTLP receiver and the MCP server bind to `127.0.0.1` only.
- Browser drive-by requests are rejected (`Origin` / `Sec-Fetch-Site` headers).
- Recorded values are redacted before they are stored or handed to an AI agent.
- Run history is encrypted at rest (AES-256-GCM, key in the OS keychain) outside your repo.
- Recording, `.NET` auto-attach, test requests and the MCP server stay off in untrusted workspaces.

## Out of scope

- Anything that requires an attacker to already have code execution on your machine.
- Apps you deliberately point FlowLens at (it records what they send).
- Vulnerabilities in the language extensions, editors or databases FlowLens integrates with.
