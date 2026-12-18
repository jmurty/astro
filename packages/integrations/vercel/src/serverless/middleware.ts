import { existsSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { AstroIntegrationLogger } from 'astro';
import { ASTRO_LOCALS_HEADER, ASTRO_MIDDLEWARE_SECRET_HEADER } from './constants.js';

const ASTRO_IS_PROXIED_VIA_EDGE_MIDDLEWARE_HEADER = 'x-astro-is-proxied-via-edge-middleware';

/**
 * It generates the Vercel Edge Middleware file.
 *
 * It creates a temporary file, the edge middleware, with some dynamic info.
 *
 * Then this file gets bundled with rolldown. The bundle phase will inline the Astro middleware code.
 *
 * @param astroMiddlewareEntryPointPath
 * @param root
 * @param vercelEdgeMiddlewareHandlerPath
 * @param outPath
 * @param middlewareSecret
 * @param logger
 * @returns {Promise<URL>} The path to the bundled file
 */
export async function generateEdgeMiddleware(
	astroMiddlewareEntryPointPath: URL,
	root: URL,
	vercelEdgeMiddlewareHandlerPath: URL,
	outPath: URL,
	middlewareSecret: string,
	logger: AstroIntegrationLogger,
): Promise<URL> {
	const code = edgeMiddlewareTemplate(
		astroMiddlewareEntryPointPath,
		vercelEdgeMiddlewareHandlerPath,
		middlewareSecret,
		logger,
	);
	// https://vercel.com/docs/concepts/functions/edge-middleware#create-edge-middleware
	const bundledFilePath = fileURLToPath(outPath);
	const virtualEntryId = fileURLToPath(new URL('__vercel_edge_middleware__.js', root));
	const nodeBuiltinImports = new Set<string>();
	// Loaded lazily so that importing the integration entry (`../index.js`) does not load
	// rolldown's native binding, which is not available inside deployed functions.
	const { rolldown } = await import('rolldown');
	const bundle = await rolldown({
		input: virtualEntryId,
		cwd: fileURLToPath(root),
		platform: 'browser',
		resolve: {
			// Rolldown conditions take priority over the platform defaults.
			// https://runtime-keys.proposal.wintercg.org/#edge-light
			conditionNames: ['edge-light', 'workerd', 'worker', 'browser', 'import', 'default'],
		},
		transform: {
			// Vercel Edge runtime targets ESNext, because Cloudflare Workers update v8 weekly
			// https://github.com/vercel/vercel/blob/1006f2ae9d67ea4b3cbb1073e79d14d063d42436/packages/next/scripts/build-edge-function-template.js
			target: 'esnext',
		},
		// Rolldown reports unresolved imports as warnings and keeps them external,
		// so collect Node.js built-ins from the logs to fail with a helpful hint.
		onLog(level, log, defaultHandler) {
			if (log.code === 'UNRESOLVED_IMPORT' && log.exporter && isNodeBuiltin(log.exporter)) {
				nodeBuiltinImports.add(log.exporter);
				return;
			}
			defaultHandler(level, log);
		},
		plugins: [
			{
				name: 'vercel:edge-middleware',
				resolveId(source) {
					if (source === virtualEntryId) {
						return virtualEntryId;
					}
				},
				load(source) {
					if (source === virtualEntryId) {
						return code;
					}
				},
			},
			{
				name: 'rolldown-namespace-node-built-in-modules',
				resolveId(source) {
					if (builtinModules.includes(source)) {
						// Ensure node built-in modules are namespaced with `node:`.
						return { id: `node:${source}`, external: true };
					}
				},
			},
		],
	});

	try {
		await bundle.write({
			file: bundledFilePath,
			format: 'esm',
			minify: false,
			// Permit use of dynamic imports by inlining to the bundled file
			// Fixes error:
			//
			//   [INVALID_OPTION] Invalid value for option "output.file" - When
			//   building multiple chunks, the "output.dir" option must be used,
			//   not "output.file". You may set `output.codeSplitting` to
			//   `false` when using dynamic imports.
			//
			// https://rolldown.rs/reference/OutputOptions.codeSplitting
			codeSplitting: false,
		});
	} finally {
		await bundle.close();
	}

	if (nodeBuiltinImports.size > 0) {
		logger.error(
			`Vercel does not allow the use of Node.js built-ins in edge functions. Please ensure your middleware code and 3rd-party packages don’t use Node built-ins.`,
		);
		throw new Error(
			`Vercel does not allow the use of Node.js built-ins in edge functions: ${[...nodeBuiltinImports].join(', ')}.`,
		);
	}

	return pathToFileURL(bundledFilePath);
}

/**
 * Whether `id` is a Node.js built-in, with or without the `node:` prefix.
 */
function isNodeBuiltin(id: string): boolean {
	const name = id.startsWith('node:') ? id.slice('node:'.length) : id;
	return builtinModules.includes(name);
}

/**
 * Return true if the given `request` is being proxied via edge middleware, in
 * which case you may wish to skip middleware logic that would otherwise be
 * duplicated.
 */
export function isProxiedViaEdgeMiddleware(request: { headers?: Headers | HeadersInit }) {
	return Boolean(new Headers(request.headers).get(ASTRO_IS_PROXIED_VIA_EDGE_MIDDLEWARE_HEADER));
}

function edgeMiddlewareTemplate(
	astroMiddlewareEntryPointPath: URL,
	vercelEdgeMiddlewareHandlerPath: URL,
	middlewareSecret: string,
	logger: AstroIntegrationLogger,
) {
	const middlewarePath = JSON.stringify(
		fileURLToPath(astroMiddlewareEntryPointPath).replace(/\\/g, '/'),
	);
	const filePathEdgeMiddleware = fileURLToPath(vercelEdgeMiddlewareHandlerPath);
	let handlerTemplateImport = '';
	let handlerTemplateCall = '{}';
	if (existsSync(filePathEdgeMiddleware + '.js') || existsSync(filePathEdgeMiddleware + '.ts')) {
		logger.warn(
			'Usage of `vercel-edge-middleware.js` is deprecated. You can now use the `waitUntil(promise)` function directly as `ctx.locals.waitUntil(promise)`.',
		);
		const stringified = JSON.stringify(filePathEdgeMiddleware.replace(/\\/g, '/'));
		handlerTemplateImport = `import handler from ${stringified}`;
		handlerTemplateCall = `await handler({ request, context })`;
	} else {
	}
	return `
${handlerTemplateImport}
import { onRequest } from ${middlewarePath};
import { createContext, trySerializeLocals } from 'astro/middleware';

import { next as vercelNext } from "@vercel/functions";

export default async function middleware(request, context) {
	const ctx = createContext({
		request,
		params: {},
		clientAddress: request.headers.get('x-real-ip') || undefined,
	});
	Object.assign(ctx.locals, { vercel: { edge: context }, ...${handlerTemplateCall} });
	const { vercel, ...locals } = ctx.locals;

	// Apply cache provided from context if available
	if (context.cache) {
		ctx.cache = context.cache;
	}

	const requestHeaders = new Headers(request.headers);
	requestHeaders.set('${ASTRO_MIDDLEWARE_SECRET_HEADER}', '${middlewareSecret}');
	requestHeaders.set('${ASTRO_LOCALS_HEADER}', trySerializeLocals(locals));

	requestHeaders.set('${ASTRO_IS_PROXIED_VIA_EDGE_MIDDLEWARE_HEADER}', '1');

	const next = async () => {
		// Apply request headers from context
		for (const [name, value] of ctx.request.headers) {
			requestHeaders.set(name, value);
		}

		const proxiedResponse = await fetch(request.url, {
			method: request.method,
			// Redirects from the rendered route must reach the client, not be followed here.
			redirect: 'manual',
			headers: requestHeaders,
			...(request.body ? { body: request.body, duplex: 'half' } : {}),
		});

		const response = new Response(proxiedResponse.body, {
			status: proxiedResponse.status,
			statusText: proxiedResponse.statusText,
			headers: proxiedResponse.headers,
		});

		// Append cookies from Astro.cookies
		for(const setCookieHeaderValue of ctx.cookies.headers()) {
			response.headers.append('set-cookie', setCookieHeaderValue);
		}

		// Apply cache headers from Astro.cache
		ctx.cache[Symbol.for('astro:cache:apply')]?.(response, ctx.request)

		return response;
	};

	// Provide a customised version of the Vercel routing middlewere 'next()'
	// helper. Return the result of this function instead of the default next
	// function to trigger Vercel's routing middleware handling
	ctx.locals.vercel.edge.next = (init) => {
		// Apply request headers from context
		for (const [name, value] of ctx.request.headers) {
			requestHeaders.set(name, value);
		}

		// Apply provided request headers (may override headers from context)
		for (const [name, value] of new Headers(init?.request?.headers)) {
			requestHeaders.set(name, value);
		}

		const responseHeaders = new Headers(init?.headers ?? {});

		// Append cookies from Astro.cookies
		for(const setCookieHeaderValue of ctx.cookies.headers()) {
			responseHeaders.append('set-cookie', setCookieHeaderValue);
		}

		// Apply cache headers from Astro.cache
		ctx.cache[Symbol.for('astro:cache:apply')]?.({headers: responseHeaders}, ctx.request)

		return vercelNext({
			request: { headers: requestHeaders },
			headers: responseHeaders,
 		});
 	};

	return await onRequest(ctx, next);
}`;
}
