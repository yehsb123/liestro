# ADR 0013: Caching, a proxy in front, memory per person, web push and firmer outside contracts

- Status: Accepted, not yet run (see `docs/STATUS.md`)
- Date: 2026-12-25
- Changes ADR 0011 (memories belonged to a session) and ADR 0012 (there was no web push)

## Decision

- **Only static files may be cached.** `StaticFiles` gives each an address with a hash of its content,
  an ETag and a year. The service worker and the manifest keep their address and are asked about each
  time. Every other answer stays `no-store`.
- **A CDN gets the files and not the site.** With `LIESTRO_ASSET_URL` the page takes its style and icon
  from another origin, the style with an `integrity` hash. The script stays in the page, because it can
  read the credential. A CDN in front of everything would see credentials and chats.
- **TLS is Caddy's.** `deploy/Caddyfile` has two hosts. `checkFront` stops a server whose origins
  overlap and warns about addresses without encryption. No `X-Forwarded-*` header is believed.
- **Memory belongs to a person.** A memory worker's volume is named after the owner in the saved
  session. `openIsolationProof` works the name out again, so a worker with another person's volume is
  refused. Files, browser profiles and everything else still belong to one session.
- **A push is empty.** It wakes the phone and says nothing, so no content has to be encrypted and the
  browser's keys are not kept. Only the known push services are called. It is off until a key and a
  contact are set. A withdrawn device is asked about before each push.
- **A browser launch is code up to the worker.** `createBrowserLauncher` checks the isolation before
  Chromium opens the profile and again after, keeps one tab and always removes the worker.
  `chromiumLaunch` holds the options for Playwright. `BrowserWorkers`, which runs the worker, is open.
- **A desktop's viewer only watches.** An offer that sends video is refused, and so is a candidate that
  points at the server or a metadata service. A desktop that does not answer in 15 seconds is given up
  on. TURN passwords last 70 minutes. No public STUN server is built in.

## Consequences

- Memories that were saved per session before this are not found any more. Nothing moves them.
- Any session of a person can read what was remembered in another, and so can the agents in it.
- The makers of the browsers learn when a notice was sent. That is why push is off by default.
- An iPhone allows push only for a page on the home screen. That has a storage of its own, so the page
  now takes a pairing address by hand.
- A new push service has to be added to the list in `web-push.ts` before its browser can be woken.
- Changing `LIESTRO_KEY_PUSH` ends every subscription. Each device has to switch notices off and on.
