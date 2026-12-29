import { databases, Resource } from 'harper';

export class Seeds extends Resource {
	async get() {
		const { Seed, Added } = databases[this.getId()];
		return {
			changed: (await Seed.get('old'))?.label,
			inserted: (await Seed.get('new'))?.label,
			inferred: (await Added?.get('new'))?.label,
		};
	}
}

export class SeedEvents extends Resource {
	async get() {
		const subscription = await databases[this.getId()].Seed.subscribe({
			startTime: 1,
			isCollection: true,
			includeSuperseded: true,
			rawEvents: true,
		});
		const timer = setTimeout(() => subscription.close(new Error('Missing end marker')), 10000);
		const labels = [];
		try {
			for await (const event of subscription) {
				if (event.id === 'end') return { labels };
				if (event.id) labels.push(event.value.label);
			}
			throw new Error('Subscription ended before the marker');
		} finally {
			clearTimeout(timer);
			subscription.end();
		}
	}
}
