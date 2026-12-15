# Hypothesis Forker 🔀🐛

**A debugging agent that races its hypotheses in parallel forked Archil sandboxes.**

When a test fails, a person usually tries one theory, rolls it back, then tries the next. Hypothesis Forker
tries them all at once. It forms several competing theories about the root cause, gives each one its own
copy-on-write fork of a fully set-up sandbox, and lets a Claude agent try a fix in each fork. It keeps the
fix that actually makes the tests pass and reports why the other theories failed.

**Video (71 s):** https://youtu.be/Ly7FU6cjb7w, a live race on a real bug from the `cookie` library.
**Live app:** https://hypothesis-forker.vercel.app

## For judges

- **Watch without anything:** open the live app and click any run under *Past runs* to replay it step by step, with the agent narrating.
- **Start your own race:** type this access code in the *Access code* field:

  ```
  cobalt-violet-ember-445
  ```

  Every run spends real Archil and Claude credit, so the live app allows 10 runs a day (UTC) and uses Claude Haiku 5.5. If today's runs are used up, the page says so; try again the next day, or DM [@anki_anc](https://x.com/anki_anc) on X.
- **Good first race:** click *Use the demo bug*, or try the real bug below: repo `github.com/nehaiqoo-source/cookie-bug-248`, test command `npx vitest run src/parse-set-cookie.spec.ts`. Each race takes under a minute.
- **Or run it yourself** with your own Archil and Claude keys: see [Setup](#setup), then `npm start`.

The page is on Vercel and the races run on a VPS (https://207-180-232-37.sslip.io) that drives the Archil sandboxes. If the VPS is down, the page plays a recorded run instead.

## What it did on real code

### A real bug from a real library

[jshttp/cookie](https://github.com/jshttp/cookie) is the cookie parser behind Express and much of the npm ecosystem. In November 2025 its maintainers fixed a bug where `parseSetCookie("key=value; HttpOnly=true; Secure=false")` dropped `httpOnly` and `secure`, so a cookie marked HttpOnly and Secure came back as a plain cookie ([#248](https://github.com/jshttp/cookie/pull/248)).

[nehaiqoo-source/cookie-bug-248](https://github.com/nehaiqoo-source/cookie-bug-248) is the library exactly as it was before that fix, plus the maintainers' own regression test; the library code is untouched. First live run on Archil with Claude Haiku 5.5 (Dec 15, 2026), 46 s from start to patch:

| | Hypothesis | Result |
|---|---|---|
| h1 | Boolean-attribute handling only runs for attributes without `=` | 🏆 fixed it; the maintainers' test passes |
| h2 | The name/value split misclassifies `Name=value` attributes | ruled out, no change |
| h3 | The fix must set the flag without parsing the value | also passes |
| h4 | The tests run a stale build instead of `src/index.ts` | ruled out, no change |

The winning patch makes `HttpOnly`, `Secure` and `Partitioned` count whatever value follows them, which is what the maintainers' fix ([`71798d7`](https://github.com/jshttp/cookie/commit/71798d72650df42288f74e5ab49b65ec44df74fe)) does; the agent got there without seeing that commit. In the second run, the one in the video, the theories came out differently and h2 won with a patch written another way but with the same behavior. Both runs are under Past runs on the live app.

### The bundled demo bug

Real run on the bundled demo bug, with Claude Haiku 5.5 on Archil (Dec 14, 2026):

| | Hypothesis | Result |
|---|---|---|
| h1 | Percentage discount is computed on the pre-coupon subtotal | 🏆 fixed it in 4 steps (20 s); all 6 tests pass |
| h2 | Discount cap applied to the wrong quantity | ruled itself out (12 s) |
| h3 | Rounding or float handling in `money.js` | ruled itself out (13 s) |
| h4 | The test expectation is wrong, not the code | ruled itself out (13 s) |

The tempting suspect (a rounding helper) was tested and dropped in parallel, and the winning patch changes
three lines of `src/cart.js`.

## The app

```bash
npm start        # opens http://127.0.0.1:4173
```

Fill in a repo (a local folder or a `github.com/owner/repo` URL; the live app takes GitHub URLs only), what is wrong, and the test command, then
**Start the race**. The page shows each step live, with the agent saying what it is doing: the base sandbox being prepared, one lane per hypothesis
branching off it, every file each agent reads or edits and every command it runs, then a verdict per lane.
The winning patch is shown as a diff you can copy or download. Past runs stay in the list and replay.

- `npm run rehearsal` runs the same page on local folders with a scripted model: free, for trying the UI.
- The server listens on 127.0.0.1 only and refuses other host names and cross-site requests (public mode adds its own host name and the sites you allow; see [Running it on a server](#running-it-on-a-server)).
- `npm run build:site` builds `site/`, the page deployed to Vercel: it talks to the live server and, if that is down, replays the runs in `recordings/*.json`.

## How it uses Archil

Every hypothesis needs the same starting point: the repo uploaded, dependencies installed, a git baseline.
Doing that N times would be slow. Archil sandbox **forks** solve it.

1. **`sandboxes.create`**: one base sandbox (Firecracker microVM, `node:24-bookworm`).
2. **`files.uploadFile` + `exec`**: the repo is uploaded as a tarball, `git init`, and `npm ci` runs **once**.
3. **`stop` + `fork` × N**: the base is stopped and forked once per hypothesis. Each fork is a
   copy-on-write branch of the base's root disk, so every agent starts in a fully set-up machine
   in seconds, and changes in one fork never leak into another.
4. **`exec`, `files.uploadFile/downloadFile`**: each agent reads files, edits them, and runs the tests in its own fork.
5. **Judging**: the orchestrator runs the test command itself in each fork and reads `git diff`.
   A fix wins only if the tests pass **and** no test file was edited.
6. **`delete`**: every fork, then the base, is deleted at the end, also on errors and Ctrl-C.

The code is in [`src/archil-box.ts`](src/archil-box.ts) (about 90 lines). The rest of the app talks to a
small `Box` interface, so the same flow also runs on local temp folders with `--local`.

## Setup

Needs Node 22.19+ (it runs the TypeScript directly, no build step).

```bash
npm install
cp .env.example .env   # then paste your keys into .env (or export them in your shell)
```

- **Archil**: create an API key at <https://console.archil.com/api-keys> and set `ARCHIL_API_KEY`
  (and `ARCHIL_REGION`, default `aws-us-east-1`).
- **Claude**: run `ant auth login`, or set `ANTHROPIC_API_KEY`.

## Run it from the terminal

```bash
# the bundled demo: a shopping cart with one seeded bug
npm run demo            # on Archil sandboxes
npm run demo:local      # same flow, local temp folders, no Archil account needed

# your own repo
node --env-file-if-exists=.env src/cli.ts --repo ../my-app --bug "login fails when email has a plus sign" --test "npm test"
```

Prefer a terminal? The same flow runs as a CLI. Useful options: `-n 5` (number of hypotheses, default 4), `--first-wins` (stop the others once one
passes), `--setup "pip install -r requirements.txt"` with `--image python:3.13` for Python repos.
`node src/cli.ts --help` lists everything.

Output goes to `forker-out/<timestamp>/`:

| File | What |
|---|---|
| `fix.patch` | The winning change. Apply with `git apply`. Your repo is never modified. |
| `report.md` | Every hypothesis, what its agent did, and why it won or lost. |
| `hypotheses.json` | The hypotheses as the model wrote them. |
| `logs/h<N>.log` | Each agent's actions. |

## The demo bug

[`demo/buggy-cart`](demo/buggy-cart) is a cart total with a percentage discount (capped at $50) and a
fixed-amount coupon. One of six tests fails: the total is off when a coupon and a discount are used
together. The tempting guess is a rounding bug (there is a `round2` helper sitting right there). The real
cause is the order of operations. That is the point of racing hypotheses: the wrong guesses get ruled out
in parallel instead of one after another.

## Limits

- Free Archil plans run 5 sandboxes at once. The default of 4 hypotheses fits next to the base.
- Archil reserves vCPU × time-to-live from the monthly quota when a sandbox starts, so sandboxes are small
  (1 vCPU, 2 GiB, 20 minutes). The app tells you when the month's quota is used up.
- Files named `.env`, `.env.*` and `*.pem` are never uploaded, and agent commands never see your keys.
- Each agent gets 15 steps by default (`--max-steps`). Each test run has a 10-minute timeout.
- Repos are uploaded without `node_modules`, `.git` and virtualenvs; dependencies are installed fresh.

## Development

```bash
npm test             # unit + integration tests (local boxes, scripted model, no keys needed)
npm run typecheck
npm run smoke:archil # live check of the Archil box against your account (needs ARCHIL_API_KEY)
```

## Running it on a server

Set these in `.env` next to the keys, then run `npm start` behind an HTTPS proxy (the live app uses Caddy and a systemd service):

| Variable | What it does |
|---|---|
| `HF_PUBLIC_HOST` | The public hostname, e.g. `forker.example.com`. Turns on public mode. |
| `HF_ACCESS_CODE` | Required in public mode (8+ characters): starting or stopping a run asks for it. |
| `HF_DAILY_RUNS` | Most runs that can start per UTC day (default 20). |
| `HF_MODELS` | Comma-separated model ids to offer, e.g. `claude-haiku-5-5` (default: all three). |
| `HF_CORS_ORIGINS` | Comma-separated sites whose pages may call this server, e.g. `https://hypothesis-forker.vercel.app`. |

In public mode the app only takes public GitHub repos and the demo bug, never a folder on the server. It still listens on 127.0.0.1 only; the proxy is what faces the internet.

---

Built for the [Archil Holiday Hackathon](https://archil.com/holiday-hackathon). MIT license.
