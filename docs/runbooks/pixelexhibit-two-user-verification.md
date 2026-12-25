# Runbook: Two-User Verification on `internetmatt/pixelexhibit` (`studies/christmas-tree/index.html`)

This runbook wires a real **Slack App** (`POST /api/slack/actions`), **Linear `factory-ready` webhook** (`POST /api/webhooks/linear`), and **draft-only GitHub PAT** onto `internetmatt/pixelexhibit` (`studies/christmas-tree/index.html`) to verify **ADR 0001** (voice prepares, signed Slack tap approves; zero automated merge) with two distinct Slack/Linear users:

1. **User 1 — Operator (`admin` / `operator`):** Slack User ID is on `SLACK_APPROVER_ALLOWLIST`, holds merge authority on `internetmatt/pixelexhibit`.
2. **User 2 — Pixel Exhibit Member (non-operator):** Can create/label Linear issues (`factory-ready`), view Slack cards, and speak voice commands, but their Slack User ID is **not** on `SLACK_APPROVER_ALLOWLIST`.

---

## 0. Pre-flight Check on `<path-to-pixelexhibit.com>`

Before running the live GitHub Draft PR step:

1. Ensure `studies/christmas-tree/index.html` is pushed to `origin/main` on `internetmatt/pixelexhibit` (local commit `0feeb4a` currently sits ahead/diverged from `origin/main` `9b8ea06`).
2. Enable GitHub Branch Protection on `main` (`internetmatt/pixelexhibit` → **Settings → Branches**):
   - Require a pull request before merging.
   - Restrict who can push/merge so the non-operator Pixel Exhibit member cannot merge to `main`.

---

## 1. Create the Draft-Only Fine-Grained GitHub PAT

In GitHub (**Settings → Developer settings → Personal access tokens → Fine-grained tokens**):

- **Repository access:** **Only select repositories** → `internetmatt/pixelexhibit`
- **Repository permissions:**
  - **Contents:** Read and write (creates `iggy/<traceId>` branch + commits `studies/christmas-tree/index.html`)
  - **Pull requests:** Read and write (opens `draft: true` PRs; `createGitHubConnector` exposes zero merge methods)
  - **Metadata:** Read-only (required)

---

## 2. Create the Slack App (from Manifest)

1. Open [api.slack.com/apps](https://api.slack.com/apps) → **Create New App** → **From an app manifest**.
2. Paste `examples/synthetic-surfaces-workbench/slack-app-manifest.yaml`.
3. Install the app to your workspace and invite `@Iggy Factory Bot` to your `#approvals` channel (e.g. `/invite @Iggy Factory Bot`).
4. Collect:
   - `SLACK_BOT_TOKEN` (`xoxb-...`) from **OAuth & Permissions**
   - `SLACK_SIGNING_SECRET` from **Basic Information → App Credentials**
   - `SLACK_CHANNEL_ID` (right-click `#approvals` → **View channel details** → copy Channel ID at the bottom)
   - Operator's Slack User ID (`U...`) for `SLACK_APPROVER_ALLOWLIST` (Profile → `⋮` → **Copy member ID**). Do **not** include the non-operator Pixel Exhibit member's Slack User ID.

---

## 3. Start Workbench + HTTPS Tunnel

```bash
cd <path-to-agent-durable-aws-variants>
cp examples/synthetic-surfaces-workbench/.env.example examples/synthetic-surfaces-workbench/.env.local
# Fill in GITHUB_TOKEN, SLACK_*, LINEAR_* in examples/synthetic-surfaces-workbench/.env.local

pnpm --filter @agent-durable/example-synthetic-surfaces-workbench dev
```

In a second terminal, expose `127.0.0.1:4899` over HTTPS:

```bash
cloudflared tunnel --url http://127.0.0.1:4899
# or: ngrok http 4899
```

Verify tunnel health (read-only, safe before wiring webhooks):

```bash
curl -sS https://<YOUR_TUNNEL_HOST>/health
```

Update the two webhook URLs with `https://<YOUR_TUNNEL_HOST>`:

1. **Slack App → Interactivity & Shortcuts → Request URL:** `https://<YOUR_TUNNEL_HOST>/api/slack/actions`
2. **Linear → Settings → API → Webhooks → New webhook:**
   - URL: `https://<YOUR_TUNNEL_HOST>/api/webhooks/linear`
   - Resource types: **Issues**
   - Copy **Signing secret** → `LINEAR_WEBHOOK_SECRET` in `.env.local`
   - Create a personal/workspace API key → `LINEAR_API_KEY` in `.env.local` (restart workbench after updating `.env.local`).

---

## 4. Two-User Verification Checklist

| Step | Actor | Action | Expected Result |
| :--- | :--- | :--- | :--- |
| 1 | Pixel Exhibit Member (non-operator) | Create a Linear issue targeting `studies/christmas-tree/index.html` and add label `factory-ready`. | `POST /api/webhooks/linear` verifies `Linear-Signature`, creates suspended `run-N`, comments on Linear with run/trace ID, and posts a Block Kit card to Slack `#approvals`. |
| 2 | Either user | In workbench **Voice & Speech**, click `Mutating: approve deploy to prod` (or speak it). | `spoken_authority_blocked` (ADR 0001). Handoff reminder posted to Slack card thread + Mobile push. Run stays `awaiting_approval`. |
| 3 | Pixel Exhibit Member (non-operator) | Tap **Approve** on the Slack Block Kit card. | `POST /api/slack/actions` verifies HMAC, rejects `actorId` with `approver_not_allowed`, replies ephemerally in Slack, logs alert in `#ops-alerts`. Run stays `awaiting_approval`. |
| 4 | Operator (`U_OPERATOR`) | Tap **Approve** on the Slack Block Kit card. | `POST /api/slack/actions` validates HMAC + allowlist + `scopeRevision`, ACKs `<3s`, replays `model-iter-1` at `$0`, creates branch `iggy/<traceId>` + **Draft PR** (`draft: true`) on `internetmatt/pixelexhibit`, posts Draft PR linkback to Linear + Slack thread. |
| 5 | Operator | Inspect the Draft PR on GitHub. | PR is **Draft** targeting `studies/christmas-tree/index.html`; **zero automated merge** occurred. Operator manually reviews/closes/merges. |
