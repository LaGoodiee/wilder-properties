// Listings come from the Cloudflare Worker (see /worker). Vercel forwards /api/properties to it
// (vercel.json), so the default "" means "this same website". Set a full Worker URL only for local testing.
window.WP_CONFIG = {
  api: ""
};
