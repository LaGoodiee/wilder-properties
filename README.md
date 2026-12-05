# wilder-properties
Website for Wider Properties Ltd (www.widerpropertiesltd.com).

- The site (HTML/CSS/JS in this folder) is static and hosted on Vercel, which also holds the domain.
- Listings, photos, videos, the admin panel, per-property pages and the sitemap come from the
  Cloudflare Worker in [`worker/`](worker/README.md). Vercel forwards those paths to it (`vercel.json`).
- `templates/property.html` is the page shell the Worker fills in for each `/property/<slug>` page,
  so header and footer changes made here show up there too.
- If the Worker can't be reached, the site falls back to the listings written into `app.js`.
