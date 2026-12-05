// Wider Properties — Cloudflare Worker
// D1 (env.DB): listings, admin users, settings.   R2 (env.MEDIA): photos and videos.
//
// Public (the Vercel site proxies these paths, see /vercel.json):
//   GET /api/properties            published listings (JSON)
//   GET /site/property/<slug>      full HTML page for one listing (served at /property/<slug>)
//   GET /site/sitemap.xml          sitemap incl. every published listing (served at /sitemap.xml)
//   GET /media/<key>               photo / video from R2 (Range support for video seeking)
// Admin (email + password):
//   GET  /admin
//   POST /api/admin/login {email,password} | /logout | /password {current,next}
//   GET  /api/admin/me
//   GET/POST /api/admin/properties, PUT/DELETE /api/admin/properties/:id
//   PUT  /api/admin/upload?name=x  (raw body)
//   GET/POST /api/admin/users, DELETE /api/admin/users/:id, POST /api/admin/users/:id/reset
//   POST /api/admin/import/list | /import/one   (one-time copy from Sanity)

import ADMIN_HTML from "./admin.html";

const SESSION_HOURS = 12;
const MAX_FAILS = 5, LOCK_MINUTES = 15;
const PBKDF2_ITER = 100000;
const MB = 1024 * 1024;

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const p = url.pathname;
    PUBLIC = (env.PUBLIC_URL || url.origin).replace(/\/$/, "");
    try {
      if (p === "/api/upload") return await ticketUpload(req, env, url);
      if (req.method === "OPTIONS") return cors(req, env, new Response(null, { status: 204 }));
      if (p === "/") return Response.redirect(url.origin + "/admin", 302);
      if (p === "/admin" || p === "/admin/") return html(ADMIN_HTML.replaceAll("__MAX_VIDEO_MB__", String(maxVideoMb(env))));
      if (p === "/robots.txt") return new Response("User-agent: *\nAllow: /media/\nDisallow: /\n", { headers: { "Content-Type": "text/plain" } });
      if (p === "/api/properties" && req.method === "GET") return cors(req, env, await publicList(req, env));
      if (p === "/site/sitemap.xml") return await sitemap(env);
      if (p.startsWith("/site/property/")) return await propertyPage(env, ctx, p.slice(15));
      if (p.startsWith("/media/") && (req.method === "GET" || req.method === "HEAD")) {
        let k; try { k = decodeURIComponent(p.slice(7)); } catch { return new Response("Not found", { status: 404 }); }
        return await media(req, env, k);
      }

      if (p.startsWith("/api/admin/")) {
        if (req.method !== "GET" && req.headers.get("x-wp-admin") !== "1") return json({ error: "Bad request" }, 400);
        if (p === "/api/admin/login" && req.method === "POST") return await login(req, env);
        if (p === "/api/admin/logout" && req.method === "POST") return json({ ok: true }, 200, { "Set-Cookie": cookie("", 0) });

        const user = await currentUser(req, env);
        if (!user) return json({ error: "Not signed in" }, 401);
        if (p === "/api/admin/me") return json({ email: user.email, mustChange: !!user.must_change, maxVideoMb: maxVideoMb(env) });
        if (p === "/api/admin/password" && req.method === "POST") return await changePassword(req, env, user);
        if (user.must_change) return json({ error: "Please set a new password first", mustChange: true }, 403);

        const m = p.match(/^\/api\/admin\/properties(?:\/(\d+))?$/);
        if (m) {
          const id = m[1] ? +m[1] : null;
          if (!id && req.method === "GET") return json(await adminList(env));
          if (!id && req.method === "POST") return json(await save(env, null, await req.json()), 201);
          if (id && req.method === "PUT") return json(await save(env, id, await req.json()));
          if (id && req.method === "DELETE") return json(await remove(env, id));
        }
        if (p === "/api/admin/upload" && req.method === "PUT") return json(await upload(req, env, url));
        if (p === "/api/admin/upload-ticket" && req.method === "POST") return json(await uploadTicket(env, user));
        const u = p.match(/^\/api\/admin\/users(?:\/(\d+)(\/reset)?)?$/);
        if (u) {
          if (!u[1] && req.method === "GET") return json(await listUsers(env, user));
          if (!u[1] && req.method === "POST") return json(await addUser(env, await req.json()), 201);
          if (u[1] && u[2] && req.method === "POST") return json(await resetUser(env, +u[1], user));
          if (u[1] && !u[2] && req.method === "DELETE") return json(await deleteUser(env, +u[1], user));
        }
        if (p === "/api/admin/import/list" && req.method === "POST") return json(await sanityList(env));
        if (p === "/api/admin/import/one" && req.method === "POST") return json(await sanityOne(env, (await req.json()).id));
      }
      return json({ error: "Not found" }, 404);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status, e.size != null ? { "Content-Range": `bytes */${e.size}` } : {});
      console.error(e);
      return json({ error: "Server error" }, 500);
    }
  },
};

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

/* ---------- helpers ---------- */
const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers } });
const html = (body, status = 200, extra = {}) =>
  new Response(body, { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Frame-Options": "DENY", "Referrer-Policy": "same-origin", "X-Robots-Tag": "noindex", ...extra } });
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const maxVideoMb = (env) => Math.max(1, Math.min(95, +env.MAX_VIDEO_MB || 25));
const siteUrl = (env) => (env.SITE_URL || "https://www.widerpropertiesltd.com").replace(/\/$/, "");
// Media is served from the Worker's own address (works for the site, Google and social previews).
let PUBLIC = "";
const mediaUrl = (env, key) => (key ? `${PUBLIC}/media/${key.split("/").map(encodeURIComponent).join("/")}` : null);
const arr = (s) => { try { const a = JSON.parse(s || "[]"); return Array.isArray(a) ? a : []; } catch { return []; } };
const str = (v, max = 500) => (v == null ? null : String(v).trim().slice(0, max) || null);
const slugify = (s) => String(s || "").toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/&/g, " and ").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 70) || "property";

function cors(req, env, res) {
  const origin = req.headers.get("Origin");
  const allowed = (env.ALLOWED_ORIGINS || "*").split(",").map((s) => s.trim());
  const h = new Headers(res.headers);
  if (allowed.includes("*")) h.set("Access-Control-Allow-Origin", "*");
  else if (origin && allowed.includes(origin)) { h.set("Access-Control-Allow-Origin", origin); h.append("Vary", "Origin"); }
  h.set("Access-Control-Allow-Methods", "GET, OPTIONS");
  return new Response(res.body, { status: res.status, headers: h });
}

/* ---------- public data ---------- */
const STATUS_LABEL = { sale: "For sale", rent: "For rent", other: "New listing" };
function shape(r, env) {
  return {
    id: r.id, slug: r.slug, url: r.slug ? `${siteUrl(env)}/property/${r.slug}` : null,
    status: r.status, badge: r.badge, hot: !!r.hot, title: r.title, location: r.location,
    price: r.price, oldPrice: r.old_price, priceNote: r.price_note, description: r.description, features: arr(r.features),
    duration: r.duration, note: r.note,
    video: mediaUrl(env, r.video_key), poster: mediaUrl(env, r.poster_key),
    photos: arr(r.photos).map((k) => mediaUrl(env, k)),
  };
}
const published = async (env) =>
  (await env.DB.prepare("SELECT * FROM properties WHERE published = 1 ORDER BY sort_order ASC, created_at DESC").all()).results;

async function publicList(req, env) {
  const rows = await published(env);
  return new Response(JSON.stringify({ result: rows.map((r) => shape(r, env)) }), {
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=60" },
  });
}

function parseRange(h) {
  const m = /^bytes=(\d*)-(\d*)$/.exec((h || "").trim());
  if (!m || (m[1] === "" && m[2] === "")) return null;
  if (m[1] === "") return { suffix: +m[2] };
  const offset = +m[1];
  if (m[2] === "") return { offset };
  if (+m[2] < offset) return null;
  return { offset, length: +m[2] - offset + 1 };
}

async function media(req, env, key) {
  if (!key || key.includes("..")) return new Response("Not found", { status: 404 });
  const range = parseRange(req.headers.get("range"));
  const obj = req.method === "HEAD"
    ? await env.MEDIA.head(key)
    : await env.MEDIA.get(key, { ...(range ? { range } : {}), onlyIf: req.headers }).catch(async (e) => {
        const head = range && (await env.MEDIA.head(key));
        if (head) throw Object.assign(new HttpError(416, "Range not satisfiable"), { size: head.size });
        throw e;
      });
  if (!obj) return new Response("Not found", { status: 404 });
  const h = new Headers();
  obj.writeHttpMetadata(h);
  h.set("ETag", obj.httpEtag);
  h.set("Accept-Ranges", "bytes");
  h.set("Cache-Control", "public, max-age=31536000, immutable");
  h.set("Access-Control-Allow-Origin", "*");
  if (req.method === "HEAD") { h.set("Content-Length", obj.size); return new Response(null, { headers: h }); }
  if (!("body" in obj)) return new Response(null, { status: 304, headers: h });
  if (range) {
    let start, len;
    if ("suffix" in range) { len = Math.min(range.suffix, obj.size); start = obj.size - len; }
    else { start = range.offset; len = Math.min(range.length ?? obj.size - start, obj.size - start); }
    if (start >= obj.size || len <= 0) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${obj.size}` } });
    h.set("Content-Range", `bytes ${start}-${start + len - 1}/${obj.size}`);
    h.set("Content-Length", len);
    return new Response(obj.body, { status: 206, headers: h });
  }
  h.set("Content-Length", obj.size);
  return new Response(obj.body, { headers: h });
}

/* ---------- SEO: property pages + sitemap ---------- */
// "₦220m" -> 220000000, "₦1.5b" -> 1500000000, "₦55,000,000" -> 55000000; null if not a plain price
function priceNumber(p) {
  const m = String(p || "").replace(/,/g, "").match(/(\d+(?:\.\d+)?)\s*(k|m|mil|million|b|bn|billion)?\b/i);
  if (!m || /call/i.test(p)) return null;
  const mult = { k: 1e3, m: 1e6, mil: 1e6, million: 1e6, b: 1e9, bn: 1e9, billion: 1e9 }[(m[2] || "").toLowerCase()] || 1;
  return Math.round(parseFloat(m[1]) * mult);
}
const isoDuration = (d) => { const m = /^(\d+):(\d{2})$/.exec(d || ""); return m ? `PT${+m[1]}M${+m[2]}S` : undefined; };
const isoDate = (s) => (s ? s.replace(" ", "T") + (s.endsWith("Z") ? "" : "Z") : undefined);

function summary(r) {
  if (r.description) return r.description;
  const f = arr(r.features);
  return [
    `${r.title}${r.location ? " in " + r.location : ""}.`,
    `${STATUS_LABEL[r.status] || "Available"}${r.price && !/call/i.test(r.price) ? " at " + r.price : ""}${r.price_note ? " (" + r.price_note + ")" : ""}.`,
    f.length ? f.join(", ") + "." : "",
    "Watch the tour and book an inspection with Wider Properties Ltd.",
  ].filter(Boolean).join(" ");
}
const clip = (s, n) => (s.length <= n ? s : s.slice(0, n - 1).replace(/\s+\S*$/, "") + "…");

let tplCache = { at: 0, text: "" };
async function template(env) {
  if (tplCache.text && Date.now() - tplCache.at < 5 * 60e3) return tplCache.text;
  try {
    const r = await fetch(siteUrl(env) + "/templates/property.html", { cf: { cacheTtl: 300 } });
    if (r.ok) { const t = await r.text(); if (t.includes("{{MAIN}}")) { tplCache = { at: Date.now(), text: t }; return t; } }
  } catch {}
  return tplCache.text || `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="description" content="{{DESC}}"><meta name="robots" content="{{ROBOTS}}"><link rel="canonical" href="{{URL}}"><meta property="og:title" content="{{TITLE}}"><meta property="og:description" content="{{DESC}}"><meta property="og:url" content="{{URL}}"><meta property="og:image" content="{{IMAGE}}">{{JSONLD}}<title>{{TITLE}}</title><link rel="stylesheet" href="/style.css"></head><body><main id="top">{{MAIN}}</main></body></html>`;
}
const fill = (tpl, v) => tpl.replace(/\{\{(\w+)\}\}/g, (_, k) => v[k] ?? "");
const ldScript = (obj) => `<script type="application/ld+json">${JSON.stringify(obj).replace(/</g, "\\u003c")}</script>`;

async function propertyPage(env, ctx, slug) {
  const tpl = await template(env);
  const site = siteUrl(env);
  const r = /^[a-z0-9-]{1,90}$/.test(slug)
    ? await env.DB.prepare("SELECT * FROM properties WHERE slug = ? AND published = 1").bind(slug).first()
    : null;
  if (!r) {
    return new Response(fill(tpl, {
      TITLE: "Property not available | Wider Properties Ltd", DESC: "This property is no longer listed.", ROBOTS: "noindex, follow",
      URL: site + "/properties", IMAGE: site + "/media/tour-4.jpg", JSONLD: "",
      MAIN: `<section class="pd"><div class="wrap"><h1>This property is no longer listed</h1><p class="lead">It may have been sold or let. See what is available now.</p><p style="margin-top:24px"><a class="btn gold" href="/properties">View current properties</a></p></div></section>`,
    }), { status: 404, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=60" } });
  }
  const x = shape(r, env);
  const url = `${site}/property/${r.slug}`;
  const desc = clip(summary(r), 300);
  const metaDesc = clip(summary(r), 158);
  const label = r.badge || STATUS_LABEL[r.status] || "";
  const images = [x.poster, ...x.photos].filter(Boolean);
  const cover = images[0] || site + "/media/tour-4.jpg";
  const price = priceNumber(r.price);
  const wa = `https://wa.me/2348100166268?text=${encodeURIComponent("Hello Wider Properties, I'm interested in: " + r.title + " (" + url + ")")}`;
  const title = clip(`${r.title}${r.location ? ", " + r.location.split(",").slice(-2).join(",").trim() : ""}`, 62) + " | Wider Properties";

  const ld = [
    {
      "@context": "https://schema.org", "@type": "RealEstateListing", name: r.title, description: desc, url,
      image: images.length ? images : [cover], datePosted: isoDate(r.created_at), dateModified: isoDate(r.updated_at),
      ...(r.location ? { contentLocation: { "@type": "Place", name: r.location, address: { "@type": "PostalAddress", streetAddress: r.location, addressCountry: "NG" } } } : {}),
      ...(price ? { offers: { "@type": "Offer", price, priceCurrency: "NGN", availability: "https://schema.org/InStock", businessFunction: r.status === "rent" ? "http://purl.org/goodrelations/v1#LeaseOut" : "http://purl.org/goodrelations/v1#Sell", seller: { "@type": "RealEstateAgent", name: "Wider Properties Ltd", url: site + "/" } } } : {}),
    },
    {
      "@context": "https://schema.org", "@type": "BreadcrumbList", itemListElement: [
        { "@type": "ListItem", position: 1, name: "Home", item: site + "/" },
        { "@type": "ListItem", position: 2, name: "Properties", item: site + "/properties" },
        { "@type": "ListItem", position: 3, name: r.title, item: url },
      ],
    },
  ];
  if (x.video) ld.push({
    "@context": "https://schema.org", "@type": "VideoObject", name: `Video tour: ${r.title}`, description: desc,
    thumbnailUrl: [cover], uploadDate: isoDate(r.created_at), contentUrl: x.video, embedUrl: url, ...(isoDuration(r.duration) ? { duration: isoDuration(r.duration) } : {}),
  });

  const others = (await env.DB.prepare("SELECT * FROM properties WHERE published = 1 AND id != ? AND slug IS NOT NULL ORDER BY sort_order ASC, created_at DESC LIMIT 3").bind(r.id).all()).results.map((o) => shape(o, env));

  const main = `
<section class="pd"><div class="wrap">
<nav class="crumbs" aria-label="Breadcrumb"><a href="/">Home</a><span>›</span><a href="/properties">Properties</a><span>›</span><span aria-current="page">${esc(r.title)}</span></nav>
<div class="pd-grid">
<div class="pd-media">
${x.video
  ? `<video controls playsinline preload="metadata" ${x.poster || x.photos[0] ? `poster="${esc(x.poster || x.photos[0])}"` : ""} src="${esc(x.video)}" aria-label="Video tour of ${esc(r.title)}"></video>`
  : images.length ? `<img src="${esc(images[0])}" alt="${esc(r.title)}" width="1200" height="800">` : ""}
${(x.video ? images : images.slice(1)).length ? `<div class="pd-gal">${(x.video ? images : images.slice(1)).map((s, j) => `<a href="${esc(s)}" target="_blank" rel="noopener"><img src="${esc(s)}" alt="${esc(r.title)} – photo ${j + 1}" loading="lazy" width="300" height="225"></a>`).join("")}</div>` : ""}
</div>
<div class="pd-info">
${label ? `<span class="pd-badge${r.hot ? " hot" : ""}">${esc(label)}</span>` : ""}
<h1>${esc(r.title)}</h1>
${r.location ? `<p class="loc">${esc(r.location)}</p>` : ""}
<div class="price">${esc(r.price || "Call for price")}${r.old_price ? `<s>${esc(r.old_price)}</s>` : ""}</div>
${r.price_note ? `<p class="loc">${esc(r.price_note)}</p>` : ""}
<div class="ca"><a class="btn gold" href="${esc(wa)}" target="_blank" rel="noopener">Enquire on WhatsApp</a><a class="btn ol" href="tel:+2348100166268">Call 0810 016 6268</a></div>
<a class="pd-insp" href="/contact">Book an inspection →</a>
${arr(r.features).length ? `<h2>Features</h2><ul class="ft">${arr(r.features).map((f) => `<li>${esc(f)}</li>`).join("")}</ul>` : ""}
<h2>About this property</h2><p>${esc(desc)}</p>
${r.note ? `<p class="loc" style="font-size:13px">${esc(r.note)}</p>` : ""}
</div>
</div>
${others.length ? `<h2 class="pd-more">More properties</h2><div class="pd-others">${others.map((o) => `<a href="/property/${esc(o.slug)}"><span style="${o.poster || o.photos[0] ? `background-image:url('${esc(o.poster || o.photos[0])}')` : ""}"></span><b>${esc(o.title)}</b><small>${esc(o.price || "Call for price")}${o.location ? " · " + esc(o.location) : ""}</small></a>`).join("")}</div>` : ""}
</div></section>`;

  return new Response(fill(tpl, {
    TITLE: esc(title), DESC: esc(metaDesc), ROBOTS: "index, follow, max-image-preview:large, max-video-preview:-1",
    URL: esc(url), IMAGE: esc(cover), JSONLD: ld.map(ldScript).join("\n"), MAIN: main,
  }), { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=120, s-maxage=120" } });
}

const xml = (s) => esc(s);
async function sitemap(env) {
  const site = siteUrl(env);
  const rows = await published(env);
  const newest = rows.reduce((a, r) => (r.updated_at > a ? r.updated_at : a), "2026-12-05");
  const stat = [["/", "1.0"], ["/properties", "0.9"], ["/services", "0.8"], ["/about", "0.7"], ["/contact", "0.7"]];
  const body = [
    ...stat.map(([p, pr]) => `<url><loc>${site}${p}</loc><lastmod>${(p === "/" || p === "/properties" ? newest : "2026-12-05").slice(0, 10)}</lastmod><priority>${pr}</priority></url>`),
    ...rows.filter((r) => r.slug).map((r) => {
      const x = shape(r, env);
      const imgs = [x.poster, ...x.photos].filter(Boolean);
      const video = x.video && (imgs[0])
        ? `<video:video><video:thumbnail_loc>${xml(imgs[0])}</video:thumbnail_loc><video:title>${xml("Video tour: " + r.title)}</video:title><video:description>${xml(clip(summary(r), 1000))}</video:description><video:content_loc>${xml(x.video)}</video:content_loc>${isoDuration(r.duration) ? `<video:duration>${+r.duration.split(":")[0] * 60 + +r.duration.split(":")[1]}</video:duration>` : ""}</video:video>`
        : "";
      return `<url><loc>${site}/property/${xml(r.slug)}</loc><lastmod>${r.updated_at.slice(0, 10)}</lastmod><priority>0.8</priority>${imgs.map((i) => `<image:image><image:loc>${xml(i)}</image:loc></image:image>`).join("")}${video}</url>`;
    }),
  ];
  return new Response(`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1" xmlns:video="http://www.google.com/schemas/sitemap-video/1.1">
${body.join("\n")}
</urlset>`, { headers: { "Content-Type": "application/xml; charset=utf-8", "Cache-Control": "public, max-age=600" } });
}

/* ---------- auth ---------- */
const enc = new TextEncoder();
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const b64url = (buf) => b64(buf).replace(/[+/=]/g, (c) => ({ "+": "-", "/": "_", "=": "" }[c]));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function hashPassword(pw, salt = crypto.getRandomValues(new Uint8Array(16)), iter = PBKDF2_ITER) {
  const key = await crypto.subtle.importKey("raw", enc.encode(pw), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: iter }, key, 256);
  return `pbkdf2$${iter}$${b64(salt)}$${b64(bits)}`;
}
async function checkPassword(pw, stored) {
  const [, iter, salt] = String(stored).split("$");
  if (!iter || !salt) return false;
  return safeEq(await hashPassword(pw, unb64(salt), +iter), stored);
}
function safeEq(a, b) {
  const x = enc.encode(a), y = enc.encode(b);
  let d = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) d |= (x[i] || 0) ^ (y[i] || 0);
  return d === 0;
}
let secretCache = null;
async function secret(env) {
  if (secretCache) return secretCache;
  let row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'session_secret'").first();
  if (!row) {
    const v = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
    await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('session_secret', ?) ON CONFLICT(key) DO NOTHING").bind(v).run();
    row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'session_secret'").first();
  }
  return (secretCache = row.value);
}
async function sign(env, data) {
  const k = await crypto.subtle.importKey("raw", enc.encode(await secret(env)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(await crypto.subtle.sign("HMAC", k, enc.encode(data)));
}
// Session = userId.expiry.signature; the signature also covers the password hash, so changing a password signs out other sessions.
const sessionFor = async (env, u, exp) => `${u.id}.${exp}.${await sign(env, `${u.id}.${exp}.${u.pw_hash}`)}`;
const cookie = (v, maxAge) => `wp_admin=${v}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;
const validEmail = (e) => typeof e === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) && e.length <= 200;

async function currentUser(req, env) {
  const m = (req.headers.get("Cookie") || "").match(/(?:^|;\s*)wp_admin=(\d+)\.(\d+)\.([\w-]+)/);
  if (!m || +m[2] < Date.now()) return null;
  const u = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(+m[1]).first();
  if (!u) return null;
  return safeEq(m[3], await sign(env, `${u.id}.${m[2]}.${u.pw_hash}`)) ? u : null;
}

async function login(req, env) {
  const { email, password } = await req.json().catch(() => ({}));
  const generic = "Wrong email or password";
  if (!validEmail(email) || typeof password !== "string") return json({ error: generic }, 401);
  const u = await env.DB.prepare("SELECT * FROM users WHERE email = ?").bind(email.trim()).first();
  if (!u) { await hashPassword(password); return json({ error: generic }, 401); } // same timing as a real check
  if (u.locked_until > Date.now()) return json({ error: `Too many attempts. Try again in ${Math.ceil((u.locked_until - Date.now()) / 60e3)} minute(s).` }, 429);
  if (!(await checkPassword(password, u.pw_hash))) {
    const failed = u.failed + 1;
    const lock = failed >= MAX_FAILS ? Date.now() + LOCK_MINUTES * 60e3 : 0;
    await env.DB.prepare("UPDATE users SET failed = ?, locked_until = ? WHERE id = ?").bind(lock ? 0 : failed, lock, u.id).run();
    return json({ error: lock ? `Too many attempts. Try again in ${LOCK_MINUTES} minutes.` : generic }, lock ? 429 : 401);
  }
  await env.DB.prepare("UPDATE users SET failed = 0, locked_until = 0, last_login = datetime('now') WHERE id = ?").bind(u.id).run();
  const exp = Date.now() + SESSION_HOURS * 3600e3;
  return json({ ok: true, mustChange: !!u.must_change }, 200, { "Set-Cookie": cookie(await sessionFor(env, u, exp), SESSION_HOURS * 3600) });
}

async function changePassword(req, env, u) {
  const { current, next } = await req.json().catch(() => ({}));
  if (!(await checkPassword(String(current || ""), u.pw_hash))) throw new HttpError(400, "Your current password is not correct");
  if (typeof next !== "string" || next.length < 10) throw new HttpError(400, "The new password must be at least 10 characters");
  if (next === current) throw new HttpError(400, "Choose a password different from the temporary one");
  const pw_hash = await hashPassword(next);
  await env.DB.prepare("UPDATE users SET pw_hash = ?, must_change = 0 WHERE id = ?").bind(pw_hash, u.id).run();
  const exp = Date.now() + SESSION_HOURS * 3600e3;
  return json({ ok: true }, 200, { "Set-Cookie": cookie(await sessionFor(env, { ...u, pw_hash }, exp), SESSION_HOURS * 3600) });
}

/* ---------- users ---------- */
function tempPassword() {
  const a = "abcdefghjkmnpqrstuvwxyz23456789", r = crypto.getRandomValues(new Uint8Array(12));
  return "Wider-" + [0, 4, 8].map((i) => [...r.slice(i, i + 4)].map((b) => a[b % a.length]).join("")).join("-");
}
async function listUsers(env, me) {
  const { results } = await env.DB.prepare("SELECT id, email, must_change, created_at, last_login FROM users ORDER BY id").all();
  return results.map((u) => ({ id: u.id, email: u.email, pending: !!u.must_change, lastLogin: u.last_login, me: u.id === me.id }));
}
async function addUser(env, body) {
  const email = String(body.email || "").trim().toLowerCase();
  if (!validEmail(email)) throw new HttpError(400, "Enter a valid email address");
  if (await env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(email).first()) throw new HttpError(409, "That email already has access");
  const pw = tempPassword();
  await env.DB.prepare("INSERT INTO users (email, pw_hash, must_change) VALUES (?, ?, 1)").bind(email, await hashPassword(pw)).run();
  return { email, tempPassword: pw };
}
async function resetUser(env, id, me) {
  if (id === me.id) throw new HttpError(400, "Use “Change password” for your own account");
  const u = await env.DB.prepare("SELECT email FROM users WHERE id = ?").bind(id).first();
  if (!u) throw new HttpError(404, "User not found");
  const pw = tempPassword();
  await env.DB.prepare("UPDATE users SET pw_hash = ?, must_change = 1, failed = 0, locked_until = 0 WHERE id = ?").bind(await hashPassword(pw), id).run();
  return { email: u.email, tempPassword: pw };
}
async function deleteUser(env, id, me) {
  if (id === me.id) throw new HttpError(400, "You can’t remove your own access");
  await env.DB.prepare("DELETE FROM users WHERE id = ?").bind(id).run();
  return { ok: true };
}

/* ---------- listings ---------- */
async function adminList(env) {
  const { results } = await env.DB.prepare("SELECT * FROM properties ORDER BY sort_order ASC, created_at DESC").all();
  return results.map((r) => ({
    ...shape(r, env), published: !!r.published, order: r.sort_order, fromSanity: !!r.sanity_id,
    videoKey: r.video_key, posterKey: r.poster_key, photoKeys: arr(r.photos),
  }));
}

const validKey = (k) => typeof k === "string" && /^(uploads|sanity)\/[\w.\-]+$/.test(k);

function clean(b) {
  const title = str(b.title, 200);
  if (!title) throw new HttpError(400, "Title is required");
  const status = ["sale", "rent", "other"].includes(b.status) ? b.status : "other";
  const features = (Array.isArray(b.features) ? b.features : []).map((x) => str(x, 120)).filter(Boolean).slice(0, 30);
  const photos = (Array.isArray(b.photoKeys) ? b.photoKeys : []).filter(validKey).slice(0, 20);
  return {
    status, badge: str(b.badge, 60), hot: b.hot ? 1 : 0, title, location: str(b.location, 300),
    price: str(b.price, 60), old_price: str(b.oldPrice, 60), price_note: str(b.priceNote, 120),
    description: str(b.description, 3000),
    features: JSON.stringify(features), duration: str(b.duration, 10), note: str(b.note, 500),
    video_key: validKey(b.videoKey) ? b.videoKey : null, poster_key: validKey(b.posterKey) ? b.posterKey : null,
    photos: JSON.stringify(photos), sort_order: Number.isFinite(+b.order) ? Math.round(+b.order) : 1000,
    published: b.published === false ? 0 : 1,
  };
}
const keysOf = (r) => [r.video_key, r.poster_key, ...arr(r.photos)].filter(Boolean);
// Slug is set once (from the title) so links shared or indexed by Google keep working after edits.
const ensureSlug = (env, id, title) =>
  env.DB.prepare("UPDATE properties SET slug = ? WHERE id = ? AND slug IS NULL").bind(`${slugify(title)}-${id}`, id).run();

async function save(env, id, body) {
  const v = clean(body);
  const cols = Object.keys(v);
  if (id) {
    const old = await env.DB.prepare("SELECT * FROM properties WHERE id = ?").bind(id).first();
    if (!old) throw new HttpError(404, "Listing not found");
    await env.DB.prepare(`UPDATE properties SET ${cols.map((c) => c + " = ?").join(", ")}, updated_at = datetime('now') WHERE id = ?`)
      .bind(...cols.map((c) => v[c]), id).run();
    const keep = new Set(keysOf(v));
    const gone = keysOf(old).filter((k) => !keep.has(k));
    if (gone.length) await env.MEDIA.delete(gone);
  } else {
    const r = await env.DB.prepare(`INSERT INTO properties (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")}) RETURNING id`)
      .bind(...cols.map((c) => v[c])).first();
    id = r.id;
  }
  await ensureSlug(env, id, v.title);
  return (await adminList(env)).find((x) => x.id === id);
}

async function remove(env, id) {
  const old = await env.DB.prepare("SELECT * FROM properties WHERE id = ?").bind(id).first();
  if (!old) throw new HttpError(404, "Listing not found");
  await env.DB.prepare("DELETE FROM properties WHERE id = ?").bind(id).run();
  const keys = keysOf(old);
  if (keys.length) await env.MEDIA.delete(keys);
  return { ok: true };
}

const TYPES = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm", m4v: "video/mp4" };

async function upload(req, env, url) {
  const name = (url.searchParams.get("name") || "file").toLowerCase();
  const ext = (name.match(/\.([a-z0-9]+)$/) || [])[1];
  const type = TYPES[ext];
  if (!type) throw new HttpError(400, "Only photos (jpg, png, webp) and videos (mp4, mov, webm) can be uploaded");
  const size = +req.headers.get("content-length");
  if (!size) throw new HttpError(411, "Missing file size");
  const isVideo = type.startsWith("video/");
  const limit = isVideo ? maxVideoMb(env) : 10;
  if (size > limit * MB) throw new HttpError(413, isVideo
    ? `This video is ${(size / MB).toFixed(1)} MB. The limit is ${limit} MB, so please shorten or compress it first.`
    : `Photos must be under ${limit} MB`);
  const base = name.replace(/\.[a-z0-9]+$/, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "file";
  const key = `uploads/${crypto.randomUUID().slice(0, 8)}-${base}.${ext === "jpeg" ? "jpg" : ext}`;
  await env.MEDIA.put(key, req.body, { httpMetadata: { contentType: type } });
  return { key, url: mediaUrl(env, key) };
}

/* ---------- uploads that bypass the Vercel proxy ----------
   The admin page lives on www.widerpropertiesltd.com (Vercel forwards it here), but Vercel caps request
   bodies, so files go straight from the browser to this Worker's own address. The admin page first asks
   (through Vercel, with the sign-in cookie) for a ticket: a signed pass valid for 15 minutes. */
const TICKET_MINUTES = 15;
async function uploadTicket(env, u) {
  const exp = Date.now() + TICKET_MINUTES * 60e3;
  const t = `${u.id}.${exp}.${await sign(env, `upload.${u.id}.${exp}.${u.pw_hash}`)}`;
  return { url: `${PUBLIC}/api/upload?ticket=${t}`, expires: exp };
}
function uploadCors(req, env, res) {
  const origin = req.headers.get("Origin");
  const allowed = (env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter((s) => s && s !== "*");
  const h = new Headers(res.headers);
  if (origin && allowed.includes(origin)) {
    h.set("Access-Control-Allow-Origin", origin);
    h.set("Access-Control-Allow-Methods", "PUT, OPTIONS");
    h.set("Access-Control-Allow-Headers", "Content-Type");
    h.set("Access-Control-Max-Age", "600");
    h.append("Vary", "Origin");
  }
  return new Response(res.body, { status: res.status, headers: h });
}
async function ticketUpload(req, env, url) {
  if (req.method === "OPTIONS") return uploadCors(req, env, new Response(null, { status: 204 }));
  if (req.method !== "PUT") return uploadCors(req, env, json({ error: "Not found" }, 404));
  try {
    const m = /^(\d+)\.(\d+)\.([\w-]+)$/.exec(url.searchParams.get("ticket") || "");
    if (!m || +m[2] < Date.now()) throw new HttpError(401, "Upload pass expired. Please try again.");
    const u = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(+m[1]).first();
    if (!u || u.must_change || !safeEq(m[3], await sign(env, `upload.${u.id}.${m[2]}.${u.pw_hash}`))) throw new HttpError(401, "Upload not allowed. Please sign in again.");
    return uploadCors(req, env, json(await upload(req, env, url)));
  } catch (e) {
    if (e instanceof HttpError) return uploadCors(req, env, json({ error: e.message }, e.status));
    console.error(e);
    return uploadCors(req, env, json({ error: "Upload failed" }, 500));
  }
}

/* ---------- one-time import from Sanity ---------- */
const sanityQuery = (env, q, params = {}) => {
  const u = new URL(`https://${env.SANITY_PROJECT}.api.sanity.io/v2024-01-01/data/query/${env.SANITY_DATASET || "production"}`);
  u.searchParams.set("query", q);
  for (const [k, v] of Object.entries(params)) u.searchParams.set("$" + k, JSON.stringify(v));
  return fetch(u).catch(() => { throw new HttpError(502, "Could not reach Sanity. Try again in a minute."); }).then(async (r) => {
    if (!r.ok) throw new HttpError(502, `Sanity answered ${r.status}`);
    return (await r.json()).result;
  });
};

async function sanityList(env) {
  if (!env.SANITY_PROJECT) throw new HttpError(400, "SANITY_PROJECT is not set");
  const ids = await sanityQuery(env, '*[_type=="property" && !(_id in path("drafts.**"))]|order(order asc,_createdAt desc)._id');
  return { ids: ids || [] };
}

async function copyAsset(env, src) {
  if (!src || !/^https:\/\/cdn\.sanity\.io\//.test(src)) return null;
  const file = src.split("?")[0].split("/").pop().replace(/[^\w.\-]/g, "");
  const key = `sanity/${file}`;
  if (await env.MEDIA.head(key)) return key;
  const r = await fetch(src).catch(() => { throw new HttpError(502, `Could not download ${file} from Sanity`); });
  if (!r.ok) throw new HttpError(502, `Could not download ${file} from Sanity (${r.status})`);
  const ext = (file.match(/\.([a-z0-9]+)$/i) || [])[1]?.toLowerCase();
  await env.MEDIA.put(key, r.body, { httpMetadata: { contentType: r.headers.get("content-type") || TYPES[ext] || "application/octet-stream" } });
  return key;
}

async function sanityOne(env, id) {
  if (typeof id !== "string" || !id) throw new HttpError(400, "Missing id");
  const s = await sanityQuery(env,
    '*[_id==$id][0]{_id,_createdAt,status,badge,hot,title,location,price,oldPrice,priceNote,features,duration,note,order,published,"video":video.asset->url,"poster":poster.asset->url,"photos":photos[].asset->url}',
    { id });
  if (!s) throw new HttpError(404, "Not in Sanity");
  const video_key = await copyAsset(env, s.video);
  const poster_key = await copyAsset(env, s.poster);
  const photos = [];
  for (const p of s.photos || []) { const k = await copyAsset(env, p); if (k) photos.push(k); }
  const v = clean({ ...s, title: s.title || "Untitled listing", videoKey: video_key, posterKey: poster_key, photoKeys: photos, order: s.order ?? 1000, published: s.published !== false });
  delete v.description; // Sanity listings have no description; keep any text written here since
  const cols = [...Object.keys(v), "sanity_id", "created_at"];
  const vals = [...Object.values(v), s._id, (s._createdAt || new Date().toISOString()).replace("T", " ").slice(0, 19)];
  const row = await env.DB.prepare(
    `INSERT INTO properties (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})
     ON CONFLICT(sanity_id) DO UPDATE SET ${Object.keys(v).map((c) => `${c} = excluded.${c}`).join(", ")}, updated_at = datetime('now') RETURNING id`
  ).bind(...vals).first();
  await ensureSlug(env, row.id, v.title);
  return { ok: true, title: v.title, files: [video_key, poster_key, ...photos].filter(Boolean).length };
}
