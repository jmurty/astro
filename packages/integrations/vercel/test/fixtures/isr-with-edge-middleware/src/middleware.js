/**
 * Reads the response before returning it: `next()` has to hand one back.
 *
 * @type {import("astro").MiddlewareResponseHandler}
 */
export const onRequest = async (context, next) => {
	context.request.headers.set('x-request-header', 'request-header-value');

	context.cookies.set('cookie', 'cookie-value');

	const response = await next();

	response.headers.set('x-response-header', 'response-header-value');

	return response;
};
