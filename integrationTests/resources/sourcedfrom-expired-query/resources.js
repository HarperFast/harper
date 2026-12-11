const { ExpiringCache } = tables;

// the per-record TTL pattern docs/reference/resources/resource-api.md documents for a source get
ExpiringCache.sourcedFrom({
	async get(id, context) {
		const response = await fetch(`http://127.0.0.1:${process.env.EXPIRING_ORIGIN_PORT}/item/${encodeURIComponent(id)}`);
		const maxAge = response.headers.get('Cache-Control')?.match(/max-age=(\d+)/)?.[1];
		if (maxAge) context.expiresAt = Date.now() + Number(maxAge) * 1000;
		return response.json();
	},
});
