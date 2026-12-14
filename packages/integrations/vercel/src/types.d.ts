import type { waitUntil } from '@vercel/functions';
import type { AnalyticsProps } from '@vercel/analytics';

export type VercelWebAnalyticsBeforeSend = AnalyticsProps['beforeSend'];

export interface EdgeMiddlewareLocals {
	vercel: {
		edge: {
			waitUntil: typeof waitUntil;
		};
	};
}
