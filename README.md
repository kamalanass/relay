# Relay

A private replacement for Metricool, for YouTube and TikTok: planner, analytics, competitors, and a Claude connector. One small server, your own keys, no subscription.

## Try it first (2 minutes)

With Node 22.13 or later:

    npm ci
    npm run demo

Open http://localhost:8080, password `demo-password`, then Connections > Connect a channel. All data is simulated.

## Part 1. Put it online

Relay needs a machine that stays on, with a public https address. Pick one.

### Option A: Railway (simplest, about $5 a month)

No server to manage, and the https address is included. From this folder:

    npm i -g @railway/cli
    railway login
    railway init
    railway up

This first start fails because the password is not set yet. That is expected. In the Railway dashboard:

1. Add a **volume** to the service, with the mount path `/data`. Without it, everything is erased at each deployment.
2. In the service settings, under Networking, choose **Generate Domain** and port 8080. Your address looks like `https://relay-production-xxxx.up.railway.app`.
3. In **Variables**, add `ADMIN_PASSWORD` (at least 12 characters, long and random), `RAILWAY_RUN_UID` = `0` (lets Relay write to the volume), and `TIMEZONE` = `Africa/Casablanca`.
4. Deploy the changes, then open your address and sign in.

Relay reads its address from Railway, so `BASE_URL` is not needed. Add the Google keys from Part 2 as variables too, and skip the `.env` file and the Docker command.

### Option B: your own PC or a VPS

- **PC or home server:** install Docker and Tailscale, then run `tailscale funnel --bg 8080`. It prints a stable address such as `https://my-pc.my-tailnet.ts.net`.
- **VPS:** the same Tailscale command works, with no domain to buy. With your own domain, put Caddy in front with `reverse_proxy 127.0.0.1:8080`.

Then:

    cp .env.example .env

Set `BASE_URL` to the public address, without a slash at the end. Set `ADMIN_PASSWORD` to at least 12 letters and digits: anyone can reach the sign-in page, so make it a long random one.

## Part 2. Google keys

1. In console.cloud.google.com, create a project.
2. Enable **YouTube Data API v3** and **YouTube Analytics API**.
3. In Google Auth Platform, fill in the app name and your email, and choose the **External** audience. Under Branding, use `BASE_URL/about`, `BASE_URL/privacy` and `BASE_URL/terms`, and add your address without `https://` as an authorized domain.
4. Set the publishing status to **In production**. In Testing, Google signs you out every 7 days.
5. Create an OAuth client of type **Web application**, with this redirect address: `BASE_URL/connect/google/callback` (replace BASE_URL with yours).
6. Copy the client ID and secret into `.env` as `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` (on Railway, into Variables).

Start Relay (option B only):

    docker compose up -d --build

Open your address, sign in, then Connections > Connect a channel. Google warns that the app is not verified. It is your own app: choose Advanced, then continue, and tick every permission. Repeat once per channel.

## TikTok (optional)

TikTok only lets approved apps publish publicly, and it does not approve apps made for a single owner. Relay therefore goes through Buffer, an approved partner whose free plan includes the API.

1. Create an account on buffer.com and connect one TikTok account.
2. In Buffer, open Settings, then API, and create a key. Treat it like a password.
3. Add it to the variables of Relay as `BUFFER_API_KEY`, then deploy.
4. Open the TikTok page of Relay. It shows the connected account.

Then tick "Also publish on TikTok" when scheduling, or ask Claude to use `tiktok: true`. Buffer downloads each video from a private link that expires.

The TikTok page also shows views, likes, comments, shares and average watch time. Buffer updates them once a day and stops 30 days after publishing. Relay keeps the daily history.

## Part 3. The YouTube audit

YouTube keeps every video uploaded by a new API project private until the project passes a free compliance audit. Analytics, competitors and planning work without it.

1. Request it with the form linked from https://developers.google.com/youtube/v3/guides/quota_and_compliance_audits. Describe Relay as a private tool that publishes to your own channels. The privacy policy is at `BASE_URL/privacy`. Set the `CONTACT_EMAIL` variable to show a contact address on it.
2. Until it is approved, upload the file as **private** in YouTube Studio, then choose Videos > Schedule in Relay, or ask Claude to schedule it. Test this with one video first.

For the audit, set `REVIEW_PASSWORD` to give reviewers a view-only sign-in. Never give them `ADMIN_PASSWORD`. Delete the variable once the audit is over.

If a video sent by Relay stays private, the planner marks it "Kept private".

## Part 4. Claude

In Claude, add a custom connector with the address `BASE_URL/mcp`, choose Connect, and enter your Relay password. Revoke it at any time in Connections.

Examples:

- "How did my channel do this week compared with last week?"
- "Schedule this Drive video for tomorrow at 18:00: (link)"
- "Which of my last 20 Shorts did best, and when were they published?"

Google Drive videos must be shared with "Anyone with the link".

## Good to know

- YouTube analytics arrive two to three days late.
- Videos are sent to YouTube as soon as you schedule them, and YouTube publishes them, so a short outage of your machine does not delay them.
- Relay shows YouTube's own figures and makes no scores of its own, because the YouTube API rules do not allow derived metrics.
- Back up the data volume (`relay-data` in Docker, `/data` on Railway). It holds the database and the key that encrypts your Google access.

## Development

    npm test

Runs the whole flow against a simulated YouTube.
