const { CachedScalar } = tables;

CachedScalar.sourcedFrom({
	async get(id) {
		const response = await fetch(
			`http://127.0.0.1:${process.env.SCALAR_CACHE_ORIGIN_PORT}/item/${encodeURIComponent(id)}`
		);
		if (response.status === 404) return undefined;
		return response.json();
	},
});
