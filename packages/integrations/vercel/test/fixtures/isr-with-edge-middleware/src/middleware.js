/**
 * Reads the response before returning it: `next()` has to hand one back.
 *
 * @type {import("astro").MiddlewareResponseHandler}
 */
export const onRequest = async (context, next) => {
	context.request.headers.set('x-request-header', 'request-header-value');

	context.cookies.set('cookie', 'cookie-value');

	context.cache.set({maxAge: 15, swr: 1, tags: ['cache-tag']});

	// Trigger Vercel post-middleware routing instead of Astro's
	if (context.request.headers.get('x-vercel-routing') === '1') {
		return context.locals.vercel.edge.next({
			request: { headers: {'x-request-header-vercel-routing': '1'} },
			headers: {'x-response-header': 'response-header-value'},
		});
	}

	const response = await next();

	response.headers.set('x-response-header', 'response-header-value');

	return response;
};
