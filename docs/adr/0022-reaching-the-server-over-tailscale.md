# ADR 0022: Reaching the server over Tailscale

- Status: The code is written, not yet run (see `docs/STATUS.md`)
- Date: 2026-12-25

## Decision

- **`tailscale serve` on the host stands in front, as Caddy does.** The server still listens on loopback, speaks
  no TLS and does not know the tailnet. One setup covers Docker and systemd, and no auth key is kept here.
- **`LIESTRO_TAILSCALE_HOST` gives both public addresses:** the phone's page on 443 and Spaces on 8443.
- **Two ports of one name instead of two names.** A machine has one name in its tailnet. The ports are separate
  origins but the same site, so cookies and the id of a device's lock would be shared. Neither matters now: a
  Space runs no script, the server sets no cookie, and a lock is checked against the whole origin.
- **It excludes the other address settings.** A device's lock belongs to one address, so the server refuses to
  start with two rather than choosing one.
- **Being in the tailnet is not a login.** The identity headers of Tailscale are not read. Pairing stays.

## Consequences

- If Spaces are ever allowed scripts, or the server sets a cookie, the shared name has to be looked at again.
- Funnel would make the same addresses public. The server cannot see that, so only the document warns of it.
- Not chosen: a Tailscale container in compose. It needs an auth key and would serve Docker only.
