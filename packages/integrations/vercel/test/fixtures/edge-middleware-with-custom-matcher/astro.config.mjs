import vercel from '@astrojs/vercel';
import { defineConfig } from 'astro/config';

export default defineConfig({
	output: 'server',
	adapter: vercel({
		middlewareMode: 'edge',
		// Edge middleware matches for all pathnames unless they contain 'not'
		// Default '/((?!_astro|_actions|_server-islands|_image|_vercel|api).*)'
		edgeMiddlewareMatcher: '/((?!.*not).*)'
	}),
});
