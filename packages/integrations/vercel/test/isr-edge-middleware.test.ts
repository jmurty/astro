import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { type Fixture, getVercelConfig, loadFixture } from './test-utils.ts';
import type { CacheProvider } from 'astro';
import { AstroCache } from '../../../astro/dist/core/cache/runtime/cache.js';

const matchRouteByPathname = (
	routes: { src?: string; dest?: string; middlewarePath?: string }[],
	pathname: string,
	includeMiddlewareRoute = false,
) =>
	routes.find(
		(route) =>
			route.src &&
			RegExp(route.src).exec(pathname) &&
			(includeMiddlewareRoute || !route.middlewarePath),
	);

/**
 * With `isr`, every route used to be pointed straight at the ISR function, so
 * the middleware edge function was built and deployed but never invoked — and
 * ISR skips the function entirely on a cache hit, so middleware stopped running
 * once an entry was warm.
 */
describe('ISR with edge middleware', () => {
	let fixture: Fixture;

	before(async () => {
		fixture = await loadFixture({
			root: './fixtures/isr-with-edge-middleware/',
		});
		await fixture.build({});
	});

	/** The URL `next()` forwards to, with `fetch` stubbed out. */
	async function forwardedUrl(path: string): Promise<URL> {
		const entry = new URL(
			'../.vercel/output/functions/_middleware.func/middleware.mjs',
			fixture.config.outDir,
		);
		const module = await import(entry.href);

		const originalFetch = globalThis.fetch;
		let captured: string | undefined;
		globalThis.fetch = async (url) => {
			captured = String(url);
			return new Response('ok');
		};
		try {
			await module.default(new Request(`http://example.com${path}`), {});
		} finally {
			globalThis.fetch = originalFetch;
		}

		assert.ok(captured, 'next() did not forward the request');
		return new URL(captured);
	}

	it('builds the middleware edge function', { timeout: 30000 }, async () => {
		const config = JSON.parse(
			await fixture.readFile('../.vercel/output/functions/_middleware.func/.vc-config.json'),
		);
		assert.equal(config.runtime, 'edge');
		assert.equal(config.entrypoint, 'middleware.mjs');
	});

	it('points page routes at the _isr function', { timeout: 30000 }, async () => {
		const { routes } = await getVercelConfig(fixture);
		assert.ok(matchRouteByPathname(routes, '/')?.dest?.startsWith('/_isr?'));
		assert.ok(matchRouteByPathname(routes, '/cached/123')?.dest?.startsWith('/_isr?'));
	});

	it('points routes excluded from ISR at the _render function', { timeout: 30000 }, async () => {
		const { routes } = await getVercelConfig(fixture);
		assert.equal(matchRouteByPathname(routes, '/live')?.dest, '_render');
	});

	it('leaves internal endpoints on the serverless function', { timeout: 30000 }, async () => {
		const { routes } = await getVercelConfig(fixture);
		assert.equal(matchRouteByPathname(routes, '/_image/')?.dest, '_render');
		assert.equal(matchRouteByPathname(routes, '/_server-islands/abc')?.dest, '_render');
	});

	it('relays every on-demand route kind through the middleware route', {
		timeout: 30000,
	}, async () => {
		const { routes } = await getVercelConfig(fixture);
		assert.equal(
			matchRouteByPathname(routes, '/live', true)?.middlewarePath,
			'_middleware',
			'endpoint',
		);
		assert.equal(
			matchRouteByPathname(routes, '/404/', true)?.middlewarePath,
			'_middleware',
			'404 page',
		);
		assert.equal(
			matchRouteByPathname(routes, '/notfound', true)?.middlewarePath,
			'_middleware',
			'404 page',
		);
	});

	it('relays every ISR route kind through the middleware route', {
		timeout: 30000,
	}, async () => {
		const { routes } = await getVercelConfig(fixture);
		assert.equal(
			matchRouteByPathname(routes, '/cached/123', true)?.middlewarePath,
			'_middleware',
			'cached',
		);
		assert.equal(
			matchRouteByPathname(routes, '/', true)?.middlewarePath,
			'_middleware',
			'404 page',
		);
	});

	it('does not relay internal routes through the middleware route (default edgeMiddlewareMatcher config)', {
		timeout: 30000,
	}, async () => {
		const { routes } = await getVercelConfig(fixture);
		const withMiddleware = true;
		// Despite matching routes with middleware, destination is not '_middleware'
		assert.equal(matchRouteByPathname(routes, '/_image', withMiddleware)?.dest, '_render');
		assert.ok(matchRouteByPathname(routes, '/_actions', withMiddleware)?.dest?.startsWith('/_isr'));
		assert.ok(
			matchRouteByPathname(routes, '/_server-islands', withMiddleware)?.dest?.startsWith('/_isr'),
		);
		assert.ok(matchRouteByPathname(routes, '/_astro', withMiddleware)?.dest?.startsWith('/_isr'));
		assert.ok(matchRouteByPathname(routes, '/_vercel', withMiddleware)?.dest?.startsWith('/_isr'));
	});

	it('respects custom edgeMiddlewareMatcher config', {
		timeout: 30000,
	}, async () => {
		const customFixture = await loadFixture({
			root: './fixtures/edge-middleware-with-custom-matcher/',
		});
		await customFixture.build({});

		const { routes } = await getVercelConfig(customFixture);
		const withMiddleware = true;

		assert.equal(
			matchRouteByPathname(routes, '/page-not-via-middleware', withMiddleware)?.dest,
			'_render', // Matches _render not _middleware
		);
		assert.equal(
			matchRouteByPathname(routes, '/page-via-middleware', withMiddleware)?.middlewarePath,
			'_middleware',
		);
		assert.equal(
			matchRouteByPathname(routes, '/page-via-middleware', !withMiddleware)?.dest,
			'_render',
		);

		assert.equal(
			matchRouteByPathname(routes, '/api/not-via-middleware', withMiddleware)?.dest,
			'_render', // Matches _render not _middleware
		);
		assert.equal(
			matchRouteByPathname(routes, '/api/via-middleware', withMiddleware)?.middlewarePath,
			'_middleware',
		);
		assert.equal(
			matchRouteByPathname(routes, '/api/via-middleware', !withMiddleware)?.dest,
			'_render',
		);
	});

	it('leaves prerendered pages as static files routed via the _isr function', {
		timeout: 30000,
	}, async () => {
		const { routes } = await getVercelConfig(fixture);
		assert.ok(matchRouteByPathname(routes, '/static/')?.dest?.startsWith('/_isr?'));

		const html = await fixture.readFile('../.vercel/output/static/static/index.html');
		assert.ok(html.includes('<h1>Static</h1>'));
	});

	it('keeps redirects ahead of the middleware', { timeout: 30000 }, async () => {
		const { routes } = await getVercelConfig(fixture);
		const redirect = routes.find((route) => route.src === '^/old$');
		const filesystem = routes.findIndex((route) => route.handle === 'filesystem');

		assert.equal(redirect?.status, 301);
		assert.equal(redirect?.headers.Location, '/');
		assert.ok(routes.indexOf(redirect!) < filesystem, 'redirects resolve before anything else');
	});

	it('keeps the ISR config', { timeout: 30000 }, async () => {
		const config = JSON.parse(
			await fixture.readFile('../.vercel/output/functions/_isr.prerender-config.json'),
		);
		assert.equal(config.expiration, 120);
		assert.equal(config.exposeErrBody, undefined);
	});

	it('forwards all routes to the exact same pathname (relies on Vercel routing)', {
		timeout: 30000,
	}, async () => {
		// _isr routes
		assert.equal((await forwardedUrl('/')).pathname, '/');
		assert.equal((await forwardedUrl('/api/data')).pathname, '/api/data');
		assert.equal((await forwardedUrl('/static')).pathname, '/static');
		assert.equal((await forwardedUrl('/old')).pathname, '/old');
		assert.equal((await forwardedUrl('/cached')).pathname, '/cached');

		// _render routes
		assert.equal((await forwardedUrl('/live')).pathname, '/live');
		assert.equal((await forwardedUrl('/_image')).pathname, '/_image');
		assert.equal((await forwardedUrl('/404')).pathname, '/404');
	});

	it('still caches the dynamic route the exclusion overlaps', {
		timeout: 30000,
	}, async () => {
		const { routes } = await getVercelConfig(fixture);
		assert.ok(matchRouteByPathname(routes, '/anything-else')?.dest?.startsWith('/_isr?'));
	});

	it('renders paths no route matches instead of caching them', {
		timeout: 30000,
	}, async () => {
		// The 404 catch-all reaches the middleware too. Forwarding those to `_isr`
		// would give every unmatched URL a cache entry.
		const { routes } = await getVercelConfig(fixture);
		assert.equal(matchRouteByPathname(routes, '/no/such/page')?.dest, '_render');
	});

	/** The build's middleware secret, read back out of the generated middleware. */
	async function middlewareSecret(): Promise<string> {
		const bundle = await fixture.readFile(
			'../.vercel/output/functions/_middleware.func/middleware.mjs',
		);
		const secret = /"x-astro-middleware-secret",\s*"([^"]+)"/.exec(bundle)?.[1];
		assert.ok(secret, 'the generated middleware carries no secret');
		return secret;
	}

	async function isrFetch(path: string, headers: Record<string, string> = {}) {
		const functionConfig = JSON.parse(
			await fixture.readFile('../.vercel/output/functions/_isr.func/.vc-config.json'),
		);
		const entry = new URL(
			`../.vercel/output/functions/_isr.func/${functionConfig.handler}`,
			fixture.config.outDir,
		);
		const module = await import(entry.href);

		return module.default.fetch(new Request(`https://example.com${path}`, { headers }));
	}

	it('ignores extra query string the route rewrite passed through', {
		timeout: 30000,
	}, async () => {
		const secret = await middlewareSecret();
		// No middleware header: `allowQuery` permits only 'x_astro_path' and
		// 'x_astro_path_token' params
		const response = await isrFetch(
			`/_isr?x_astro_path=%2Fapi%2Fdata&x_astro_path_token=${secret}&foo=bar`,
		);

		assert.deepEqual(await response.json(), { ok: true, query: '' });
	});

	it('still returns the response to the middleware', { timeout: 30000 }, async () => {
		const entry = new URL(
			'../.vercel/output/functions/_middleware.func/middleware.mjs',
			fixture.config.outDir,
		);
		const module = await import(entry.href);

		const originalFetch = globalThis.fetch;
		globalThis.fetch = async () => new Response('ok');
		try {
			const response = await module.default(new Request('http://example.com/'), {});
			assert.equal(response.headers.get('x-response-header'), 'response-header-value');
		} finally {
			globalThis.fetch = originalFetch;
		}
	});
});

describe('ISR with edge middleware requested but no middleware file', () => {
	let fixture: Fixture;

	before(async () => {
		fixture = await loadFixture({
			root: './fixtures/isr-edge-no-middleware/',
		});
		await fixture.build({});
	});

	it('routes straight to the ISR function', { timeout: 30000 }, async () => {
		const { routes } = await getVercelConfig(fixture);
		assert.ok(matchRouteByPathname(routes, '/')?.dest?.startsWith('/_isr?'));
	});

	it('wraps spread-route patterns in the capture group $1 references', {
		timeout: 30000,
	}, async () => {
		const { routes } = await getVercelConfig(fixture);
		assert.ok(matchRouteByPathname(routes, '/match-catch-all')?.dest?.startsWith('/_isr?'));
	});

	it('captures the full pathname as group 1 of the emitted root and spread patterns', {
		timeout: 30000,
	}, async () => {
		const { routes } = await getVercelConfig(fixture);
		const emitted = new Set(routes.map((route) => route.src));
		const shapes: Array<[src: string, pathname: string]> = [
			['^(/)$', '/'],
			['^((?:/(.*?))?/?)$', '/a/b'],
		];
		for (const [src, pathname] of shapes) {
			assert.ok(emitted.has(src), `expected the config to emit ${src}`);
			const match = new RegExp(src).exec(pathname);
			assert.ok(match, `${src} must match ${pathname}`);
			assert.equal(match[1], pathname, `group 1 of ${src} on ${pathname}`);
		}
	});

	/** The build's path token, read back out of an ISR route rewrite. */
	async function readPathToken(): Promise<string> {
		const { routes } = await getVercelConfig(fixture);
		const isrRoute = routes.find(
			(route: { dest?: string }) =>
				typeof route.dest === 'string' && route.dest.startsWith('/_isr?'),
		);
		return new URL(isrRoute!.dest, 'https://example.com').searchParams.get('x_astro_path_token')!;
	}

	async function isrFetch(path: string): Promise<Response> {
		const functionConfig = JSON.parse(
			await fixture.readFile('../.vercel/output/functions/_isr.func/.vc-config.json'),
		);
		const entry = new URL(
			`../.vercel/output/functions/_isr.func/${functionConfig.handler}`,
			fixture.config.outDir,
		);
		const module = await import(entry.href);
		return module.default.fetch(new Request(`https://example.com${path}`));
	}

	// The fixture's catch-all ([...slug].astro) renders every pathname, so a
	// trusted override that is ignored falls through to `/_isr` and would return
	// 200 here. These are the regression tests for the fail-closed guard: a
	// trusted but malformed override must 404, not render the catch-all.
	it('returns 404 for a trusted override that does not start with /', {
		timeout: 30000,
	}, async () => {
		const token = await readPathToken();
		// $0 is the reported failure value (issue #18028); $1 is what a failing
		// substitution leaves after the root fix; `relative` is any other
		// non-absolute value.
		for (const badPath of ['$0', '$1', 'relative', '']) {
			const response = await isrFetch(`/_isr?x_astro_path=${badPath}&x_astro_path_token=${token}`);
			assert.equal(response.status, 404, `expected 404 for x_astro_path=${badPath}`);
			assert.equal(
				response.headers.get('location'),
				null,
				`no redirect for x_astro_path=${badPath}`,
			);
			assert.equal(
				(await response.text()).includes('Slug:'),
				false,
				`catch-all must not render for x_astro_path=${badPath}`,
			);
		}
	});

	it('returns 404 for a trusted override with no path at all', {
		timeout: 30000,
	}, async () => {
		const token = await readPathToken();
		const response = await isrFetch(`/_isr?x_astro_path_token=${token}`);
		assert.equal(response.status, 404);
		assert.equal(response.headers.get('location'), null);
	});

	it('still renders a valid trusted override on the catch-all fixture', {
		timeout: 30000,
	}, async () => {
		const token = await readPathToken();
		const response = await isrFetch(`/_isr?x_astro_path=/cached/42&x_astro_path_token=${token}`);
		assert.equal(response.status, 200);
		assert.equal((await response.text()).includes('Slug: cached/42'), true);
	});

	it('builds no middleware function', { timeout: 30000 }, async () => {
		await assert.rejects(() =>
			fixture.readFile('../.vercel/output/functions/_middleware.func/.vc-config.json'),
		);
	});
});

describe('Middleware applies cookies and cache directives', () => {
	let middlewareModule: undefined | { default: (request: Request, args: any) => Promise<Response> };
	let cacheVercelModule: undefined | { default: () => CacheProvider };

	const headersToObject = (headers: HeadersInit | undefined) =>
		Object.fromEntries(new Headers(headers));

	const runMiddleware = async (path: string, verceRouting?: boolean) => {
		let proxiedUrl: string | undefined;
		let proxiedRequest: RequestInit | undefined;
		let response: Response | undefined;

		const originalFetch = globalThis.fetch;
		globalThis.fetch = async (url, request) => {
			proxiedUrl = String(url);
			proxiedRequest = request;

			return new Response('ok');
		};
		try {
			response = await middlewareModule?.default(
				new Request(`http://example.com${path}`, {
					headers: { 'x-vercel-routing': verceRouting ? '1' : '' },
				}),
				{
					cache: new AstroCache(cacheVercelModule?.default() ?? null),
				},
			);
		} finally {
			globalThis.fetch = originalFetch;
		}

		return { proxiedUrl, proxiedRequest, response };
	};

	before(async () => {
		const fixture = await loadFixture({
			root: './fixtures/isr-with-edge-middleware/',
		});
		await fixture.build({});

		const middlewareURL = new URL(
			'../.vercel/output/functions/_middleware.func/middleware.mjs',
			fixture.config.outDir,
		);
		middlewareModule = await import(middlewareURL.href);

		const cacheVercelURL = new URL('../../../../src/cache/provider.ts', fixture.config.outDir);
		cacheVercelModule = await import(cacheVercelURL.href);
	});

	it('edge middleware sets request header to let nested middleware know it has been invoked', {
		timeout: 30000,
	}, async () => {
		const vercelRouting = true;

		// _isr route
		let mwResult = await runMiddleware('/');
		assert.equal(
			headersToObject(mwResult.proxiedRequest?.headers)['x-astro-is-proxied-via-edge-middleware'],
			'1',
		);
		mwResult = await runMiddleware('/', vercelRouting);
		assert.equal(
			headersToObject(mwResult.response?.headers)[
				'x-middleware-request-x-astro-is-proxied-via-edge-middleware'
			],
			'1',
		);

		// _render route
		mwResult = await runMiddleware('/live');
		assert.equal(
			headersToObject(mwResult.proxiedRequest?.headers)['x-astro-is-proxied-via-edge-middleware'],
			'1',
		);
		mwResult = await runMiddleware('/live', vercelRouting);
		assert.equal(
			headersToObject(mwResult.response?.headers)[
				'x-middleware-request-x-astro-is-proxied-via-edge-middleware'
			],
			'1',
		);
	});

	it('edge middleware applies request and response headers to proxied requests', {
		timeout: 30000,
	}, async () => {
		// _isr route
		let mwResult = await runMiddleware('/');
		assert.equal(
			headersToObject(mwResult.response?.headers)['x-response-header'],
			'response-header-value',
		);
		assert.equal(
			headersToObject(mwResult.proxiedRequest?.headers)['x-request-header'],
			'request-header-value',
		);

		// _render route
		mwResult = await runMiddleware('/live');
		assert.equal(
			headersToObject(mwResult.response?.headers)['x-response-header'],
			'response-header-value',
		);
		assert.equal(
			headersToObject(mwResult.proxiedRequest?.headers)['x-request-header'],
			'request-header-value',
		);
	});

	it('edge middleware applies request and response headers to vercel routed requests', {
		timeout: 30000,
	}, async () => {
		const vercelRouting = true;

		// _isr route
		let mwResult = await runMiddleware('/', vercelRouting);
		assert.equal(
			headersToObject(mwResult.response?.headers)['x-response-header'],
			'response-header-value',
		);
		assert.equal(
			headersToObject(mwResult.response?.headers)['x-middleware-request-x-request-header'],
			'request-header-value',
		);
		// Additional header applied to Vercel routed requests in test middleware
		assert.equal(
			headersToObject(mwResult.response?.headers)[
				'x-middleware-request-x-request-header-vercel-routing'
			],
			'1',
		);

		// _render route
		mwResult = await runMiddleware('/live', vercelRouting);
		assert.equal(
			headersToObject(mwResult.response?.headers)['x-response-header'],
			'response-header-value',
		);
		assert.equal(
			headersToObject(mwResult.response?.headers)['x-middleware-request-x-request-header'],
			'request-header-value',
		);
		// Additional header applied to Vercel routed requests in test middleware
		assert.equal(
			headersToObject(mwResult.response?.headers)[
				'x-middleware-request-x-request-header-vercel-routing'
			],
			'1',
		);
	});

	it('edge middleware applies cookies to proxied responses', {
		timeout: 30000,
	}, async () => {
		// _isr route
		let mwResult = await runMiddleware('/');
		assert.equal(headersToObject(mwResult.response?.headers)['set-cookie'], 'cookie=cookie-value');

		// _render route
		mwResult = await runMiddleware('/live');
		assert.equal(headersToObject(mwResult.response?.headers)['set-cookie'], 'cookie=cookie-value');
	});

	it('edge middleware applies cookies to vercel routed responses', {
		timeout: 30000,
	}, async () => {
		const vercelRouting = true;

		// _isr route
		let mwResult = await runMiddleware('/', vercelRouting);
		assert.equal(headersToObject(mwResult.response?.headers)['set-cookie'], 'cookie=cookie-value');

		// _render route
		mwResult = await runMiddleware('/live', vercelRouting);
		assert.equal(headersToObject(mwResult.response?.headers)['set-cookie'], 'cookie=cookie-value');
	});

	it('edge middleware applies cache directives to proxied responses', {
		timeout: 30000,
	}, async () => {
		// _isr route
		let mwResult = await runMiddleware('/');
		assert.equal(
			headersToObject(mwResult.response?.headers)['vercel-cdn-cache-control'],
			'public, max-age=15, stale-while-revalidate=1',
		);
		assert.equal(
			headersToObject(mwResult.response?.headers)['vercel-cache-tag'],
			'cache-tag,astro-path:/',
		);

		// _render route
		mwResult = await runMiddleware('/live');
		assert.equal(
			headersToObject(mwResult.response?.headers)['vercel-cdn-cache-control'],
			'public, max-age=15, stale-while-revalidate=1',
		);
		assert.equal(
			headersToObject(mwResult.response?.headers)['vercel-cache-tag'],
			'cache-tag,astro-path:/live',
		);
	});

	it('edge middleware applies cache directives to vercel routed responses', {
		timeout: 30000,
	}, async () => {
		const vercelRouting = true;

		// _isr route
		let mwResult = await runMiddleware('/', vercelRouting);
		assert.equal(
			headersToObject(mwResult.response?.headers)['vercel-cdn-cache-control'],
			'public, max-age=15, stale-while-revalidate=1',
		);
		assert.equal(
			headersToObject(mwResult.response?.headers)['vercel-cache-tag'],
			'cache-tag,astro-path:/',
		);

		// _render route
		mwResult = await runMiddleware('/live', vercelRouting);
		assert.equal(
			headersToObject(mwResult.response?.headers)['vercel-cdn-cache-control'],
			'public, max-age=15, stale-while-revalidate=1',
		);
		assert.equal(
			headersToObject(mwResult.response?.headers)['vercel-cache-tag'],
			'cache-tag,astro-path:/live',
		);
	});
});
