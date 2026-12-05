# Wider Properties backend (Cloudflare Worker)

Runs the listings for www.widerpropertiesltd.com. The website and domain stay on Vercel;
Vercel forwards a few paths to this Worker (see `/vercel.json`):

| On the website            | Served by the Worker            |
|---------------------------|---------------------------------|
| `/api/properties`         | listings JSON for the site      |
| `/property/<slug>`        | a full page per listing (Google)|
| `/sitemap.xml`            | sitemap incl. every listing     |
| `/admin`, `/api/admin/*`  | the admin panel                 |

Data lives in Cloudflare: D1 database `wider-properties` (listings, admin users) and
R2 bucket `wider-properties-media` (photos, videos). Both already exist and are set in
`/wrangler.toml` (top of the repo).

## Admin panel

- Sign in with email + password at `https://www.widerpropertiesltd.com/admin` (Vercel forwards it here).
- Photos and videos upload straight to the Worker's own address with a 15-minute upload pass, because Vercel limits upload size.
- New people get a temporary password and must choose their own at first sign-in.
  Add, reset or remove people under **Team**.
- Five wrong passwords lock an account for 15 minutes.
- Videos: MP4/MOV/WebM, max **25 MB** (change `MAX_VIDEO_MB` in `/wrangler.toml`; 95 max).
  Photos are resized in the browser before upload.
- **Unpublish** hides a listing from the website (and its page returns "not found") without
  deleting it; **Publish** brings it back. Deleting also deletes its files.

## Deploy

Either connect this repo in the Cloudflare dashboard (Workers & Pages → Create → Import a
repository → root directory `worker`) so every push deploys, or from this folder:

```bash
npm install
npx wrangler login
npx wrangler deploy
```

The Worker address (`https://wilder-properties.lakimmm.workers.dev`) is set
in `/vercel.json`.

## One-time: copy listings from Sanity

Admin panel → **Import from Sanity** → Start import. Safe to run again.

## Local testing

```bash
npm run db:init:local
npm run dev        # http://localhost:8787/admin
```
