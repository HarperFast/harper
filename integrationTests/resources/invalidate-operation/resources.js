const { Product } = tables;

// one worker thread, so the origin state set through /Origin/ is the state the source reads
let price = 1;
let hold = false;
let calls = 0;
const held = [];

Product.sourcedFrom(
	class ProductOrigin extends Resource {
		async get() {
			calls++;
			if (hold) await new Promise((resolve) => held.push(resolve));
			return { id: this.getId(), price, loads: calls };
		}
	}
);

// cached when the application loads, for a test that cannot reach an isolated application over HTTP
Product.get('preloaded').catch(() => {});

export class Origin extends Resource {
	static loadAsInstance = false;
	post(target, body) {
		price = body.price ?? price;
		hold = body.hold ?? hold;
		if (!hold) for (const release of held.splice(0)) release();
		return { price, hold, calls };
	}
}
