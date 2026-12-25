# ADR 0017: A device's lock is enrolled once, right after pairing, and signs each yes

- Status: Accepted, tried in desktop Chrome with a virtual authenticator, not on a phone
- Date: 2026-12-25

## Context

ADR 0016 refuses every approval and every new device until something can tell that a person unlocked
their device. A device's credential cannot be that proof: it sits in the browser's storage for a day, and
whoever copies it acts as the device. A lock that the credential alone can enrol would prove no more than
the credential does.

## Decision

- **One WebAuthn key per device.** `webauthn.ts` checks what the browser hands over with `node:crypto`, and
  `passkeys.ts` keeps the keys. No dependency was added. ES256 and RS256 are taken, the second one
  for older Windows Hello.
- **What a yes has to pass.** The type, the challenge, the origin, no foreign frame, the hash of the RP ID, a
  person present and verified, the signature, a counter that goes up, and a key that belongs to this person
  and this device. Anything else, and anything that cannot be read, is a no. The challenge is the
  approval's digest, or the value the server handed out for a new device.
- **Enrolment rests on the pairing.** The answer to `POST /v1/pair` carries an invitation that is good once, for
  that device, for two minutes. No other route hands one out, so a stolen credential does not lead to
  one. A lock is never replaced. A device that missed the two minutes, or lost its key, is paired again.
- **No attestation.** It would say which maker built the authenticator and cost people a consent prompt. The
  one who redeems a pairing code is trusted with it already, and the code needs the lock of a device that
  is in, or `LIESTRO_PAIR_OWNER`.
- **A key is made for a device and not for a person.** The user handle is the device's id. With the person's id, a
  second phone on the same synced keychain would replace the key of the first.
- **The key has a record of its own.** `DeviceRecord` is read and written back on every renewal, which could undo a
  counter. Checks for one device run one after another, and the counter is saved before the yes.
- **The site comes from `LIESTRO_PUBLIC_URL`.** Its origin is compared in full and its host name is the RP ID.
  Browsers offer no WebAuthn on a bare IP address or without TLS, `http://localhost` aside. There the server
  has no `confirmPresence`, says so when it starts, and refuses as before.

## Consequences

- Devices that were paired before this have no lock. They can look, reject and cut off, and have to be paired
  again to approve. The first one needs `LIESTRO_PAIR_OWNER` again.
- Another host name in `LIESTRO_PUBLIC_URL` makes every lock useless, and every device is paired again.
- The default address is `http://localhost:8790`, by name: `http://127.0.0.1:8790` cannot check a lock.
- Synced keys, which is what iPhones make, always report a counter of zero. A copy of one cannot be noticed.
  Every challenge is good for one question, so an old answer is of no use either way.
- A synced key can be on the person's other devices too. It counts only together with the credential of the
  device it was enrolled for.
- Somebody who reads the answer to the pairing, or runs script in the page during those two minutes, can enrol
  their own lock. The person then finds that theirs is refused, and has to cut the device off.
- Locks are not in the backup, like the list of devices. After a restore every device is paired again.
- Invitations and the order of the checks are in one process, which is how the server is installed.
