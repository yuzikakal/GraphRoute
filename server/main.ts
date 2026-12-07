// Tiny static file server for the built Astro site. Every file in dist/ is
// embedded into the compiled binary (see scripts/gen-embed.mjs), so the
// release is a single executable — same model as the other servertunnel apps.
import { assets } from './assets.gen';

const port = Number(process.env.PORT) || 3000;
const hostname = process.env.HOST || '0.0.0.0';

function resolve(pathname: string): string | undefined {
  const path = decodeURIComponent(pathname);
  if (assets.has(path)) return assets.get(path);
  const asDir = path.endsWith('/') ? `${path}index.html` : `${path}/index.html`;
  if (assets.has(asDir)) return assets.get(asDir);
  if (assets.has(`${path}.html`)) return assets.get(`${path}.html`);
  return undefined;
}

const server = Bun.serve({
  port,
  hostname,
  fetch(req) {
    const { pathname } = new URL(req.url);
    if (pathname === '/healthz') return new Response('ok');
    if (req.method !== 'GET' && req.method !== 'HEAD') return new Response('Method Not Allowed', { status: 405 });

    const file = resolve(pathname);
    if (!file) {
      const notFound = assets.get('/404.html');
      return notFound
        ? new Response(Bun.file(notFound), { status: 404 })
        : new Response('Not Found', { status: 404 });
    }

    // Astro emits content-hashed files under /_astro/ — safe to cache forever.
    const cacheControl = pathname.startsWith('/_astro/')
      ? 'public, max-age=31536000, immutable'
      : 'public, max-age=0, must-revalidate';
    return new Response(Bun.file(file), { headers: { 'Cache-Control': cacheControl } });
  },
});

console.log(`GraphRoute listening on http://${server.hostname}:${server.port}`);
