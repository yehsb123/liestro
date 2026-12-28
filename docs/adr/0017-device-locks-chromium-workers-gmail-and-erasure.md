# ADR 0017: Device locks, Chromium workers, signing in to Gmail, and erasing a person

- Status: Accepted. Run except for a real phone and a Google account (see `docs/STATUS.md`)
- Date: 2026-12-25

## Decision

- **The device signs the digest of the approval itself.** `DeviceKeys` is the `ConfirmPresence` that was
  missing. It checks WebAuthn with `node:crypto` and no library: page, challenge, signature, that the person
  was verified and not only present, and the counter where a device has one.
- **A device registers its key within ten minutes of being paired, and once.** Later, whoever stole the
  credential of a device without a key could register one of their own. A lost key takes a new pairing.
- **Everything without a digest has a challenge of its own purpose.** Adding a device, registering a key,
  exporting and erasing each take only the challenge that was made for them.
- **Chromium is driven over a pipe, by a small driver of our own.** Playwright could not be installed here.
  `cdp-browser.ts` implements the `DriverContext` that ADR 0013 took from Playwright, so Playwright can
  still take its place. No debugging port is open.
- **A browser's worker has no network at all.** Its proxy is a socket in its directory, made for that worker
  and closed with it. That is narrower than the internal network the spec allows, and needs no root.
- **Chromium keeps its own sandbox inside the worker's.** That takes a filter that lets through three
  namespaces and chroot, for this profile only. A machine where it cannot be made gets no browser. The
  server finds out at its start by running one, and says so.
- **Gmail's sign-in ends on the device it began on.** Google sends the person to the phone's page, and the
  page hands the code over with its own credential. The refresh token is sealed like any secret. A worker
  is given an access token only, made for the approved call.
- **Erasing shuts out first and deletes last.** The order is: the deletion ledger, a note that it has begun,
  every device, every session, waiting for running tasks, then the data. The sweep goes on with one that was
  cut off.
- **An export is streamed and never stored.** Its last line says that it is whole.

## Consequences

- A lock needs `https` with a name, or `localhost`. On an IP address the server approves nothing. The default
  `LIESTRO_PUBLIC_URL` is now `http://localhost:8790`.
- Devices that were paired before this have no key and have to be paired again.
- A lock proves who is there and not what the screen showed. Whoever controls the page can show one question
  and ask for another.
- Every browser task still gets a new Chromium. What was typed for one task is gone in the next, so filling in
  a name, a password and pressing a button as three tasks does not sign in to most sites.
- After a click the page has a second to react, and up to twenty when it begins to load. A request a script
  sends later than that is cut off.
- Browsers, export and erasure need bubblewrap. With Docker they are refused, and the server's Docker image
  has no Chromium in it.
- After an erasure there remain the deletion ledger, the names of sessions, tasks and devices in the grant
  ledger, and backups made before. Restoring one of those brings nothing of it back.
- The key that seals secrets is one per installation, so it is not destroyed with a person.
