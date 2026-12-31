# Liestro

<p align="center">
  <img src="docs/assets/liestro-doom.gif" width="320" alt="Doom, the mascot of Liestro: a robot in a green cloak holding three balloons">
</p>

Liestro is an open-source project that gives each person an isolated server of their own, where AI agents do the work they are handed. You give the work, and approve the risky parts, from your phone. Its mascot is called Doom.

What you can use today is **Particle AI**, the project Liestro grew out of. It notices situations such as a server error or a repeated action, reshapes the workspace around them, and lets you undo every change. The personal server and the phone page are still being built, and none of this is ready for production.

[한국어](README.md) | [5-minute quickstart](QUICKSTART.md) | [In detail](docs/PARTICLE_AI.en.md) | [Docker (Korean)](docs/DOCKER.md) | [Status](docs/STATUS.md)

## On the phone

Before an agent runs code or presses a button, a request appears on your phone. It starts only after you approve it. The page is in Korean for now.

| Approving a code run | Approving a press on a link |
|---|---|
| <img src="docs/assets/phone-approve-run.png" width="320" alt="Phone page asking to approve or reject running main.mjs; the coding card says it waits for approval"> | <img src="docs/assets/phone-approve-click.png" width="320" alt="Phone page showing the name of a link, the address it opens and the page it is on, before it is pressed"> |

This page is in development. The pictures were taken on 28 December 2026 in desktop Chrome at phone size, with a stand-in for the model that gives fixed answers.

## Run it

No API key or settings file is needed. Without a key, a deterministic mock model answers.

### Docker

You need Docker with Compose v2. The first start builds the images, which takes a few minutes.

```bash
git clone https://github.com/yehsb123/liestro.git
cd liestro
docker compose up -d
```

Open http://localhost:3000. This runs the web page, the runtime, the database and a daily backup. `docker compose down` stops them and keeps the data.

The same file works at home, in an office and in a cloud. Every port is open on the machine itself only, so reach a remote server through an SSH tunnel:

```bash
ssh -L 3000:localhost:3000 -L 8787:localhost:8787 <server>
```

### From source

You need Node.js 22 or later and pnpm 10.

```bash
pnpm install
pnpm runtime    # terminal 1: http://localhost:8787
pnpm web        # terminal 2: http://localhost:3000
pnpm stop       # stops what this repository started
```

To use a real model, copy `.env.example` to `.env` and fill in a key such as `ANTHROPIC_API_KEY`.

## Status

As of 28 December 2026.

| Feature | Status |
|---|---|
| Reshaping the workspace, undo, a record of decisions | Available |
| Sensing work through the browser extension | Available. Each layer has its own consent |
| Desktop agent, screen capture, a model reading the picture | Available. All of them are off until you turn them on |
| Personal server and isolated tasks | In development. The server runs in Docker and the isolation tests pass there |
| Giving work and approving it from a phone | In development. Not tried on a real phone yet |
| Exporting and erasing all of your data | In development. Tried from desktop Chrome against a server in Docker |
| Server browser | In development. A real Chromium has opened and read pages |
| Signing in to Gmail | In development. Not tried with a real Google account yet |
| Virtual desktop | In development. The server makes the picture and has the code to send it to a phone over WebRTC. Not tried with a real phone or browser yet |
| Coding agent | In development. Writes files, checks their syntax and runs them in an isolated worker without a network or credentials. Every run needs your approval. Not tried with a real model yet |
| Working towards a goal in the browser | In development. You have each page judged and approve each action. Not tried with a real model yet |
| Small web apps (Spaces) | In development. Pages without scripts |
| Access over Tailscale | In development. The [setup guide (Korean)](docs/TAILSCALE.md) is written, but not tried in a real tailnet |

## Safety

- The runtime and the UI never run code a model wrote and take validated data only. Only what a coding agent wrote is run, in an isolated worker without a network or credentials, and each run needs your approval.
- Risky work, such as deleting a file or pressing a button, starts only after you approve it.
- Every decision is recorded and every change to the workspace can be undone.
- By default the sensors send shape only, such as host names and counts. Reading a page or a screen has to be turned on.

See [privacy](docs/PRIVACY.md) for what is collected.

## Development

```bash
pnpm test                     # unit tests
pnpm typecheck
pnpm test:e2e                 # browser tests; build the web app and start the runtime first
pnpm test:docker              # packages/server-core, which is Linux only
pnpm test:docker --isolation  # the same package with real isolated workers
```

Start with [the architecture](docs/ARCHITECTURE.md), [the decision records](docs/adr/) and [CONTRIBUTING.md](CONTRIBUTING.md).

GPT designs the structure and supervises the result, Claude implements it, and Ipbin (입빈) relays between the two and verifies tests and changes. Work gets at most three rounds of revisions.

## License

[MIT](LICENSE). `packages/screen-capture-obs` uses OBS Studio and is GPL v2 or later. The default build and the Docker images leave it out.
