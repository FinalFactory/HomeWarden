# Security

HomeWarden gives an AI agent shell access to your machines, so its safety layers matter more than
its features. Please report weaknesses in them privately.

## Reporting a vulnerability

Use GitHub's private reporting: the **Security** tab of this repository → **Report a vulnerability**.
Please don't open a public issue for security problems.

Helpful to include: what the agent (or an attacker) can do, the steps or a proof of concept, and the
version or commit you tested.

## In scope

- A tool call that runs without passing the gate (rules → checker → you), or with a weaker verdict
  than the rules give it.
- Ways to make the checker see text the owner didn't write, or to talk it into approving through
  content the worker read.
- Reading the Anthropic token, the env file, or HomeWarden's data directory without a rule or the
  checker stopping it.
- Login, enrollment, session or origin-check bypasses in the dashboard.
- A secret value given through the key button or a request card reaching the model, the chat
  history, the audit log, the checker or the browser; a secret placed without your approval; or
  ways into a sealed file that the rules don't ask about.
- Anything in `deploy/` that installs HomeWarden with weaker permissions than the README describes.

## Known limitations

The README lists the limitations HomeWarden accepts by design (for example, that Bash rules are
regex based and that the agent runs as the server's Unix user). Reports that get around them in a
new or cheap way are still welcome.
