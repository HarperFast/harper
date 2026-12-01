const { Passage } = tables;

// one worker thread, so what /Origin/ sets is what the source reads
const answers = new Map();
let calls = 0;

// sets no context.lastModified: only a source that reports no version revalidates without an audit entry
Passage.sourcedFrom({
	get(id, context) {
		calls++;
		const answer = answers.get(id);
		if (!answer) return;
		// keepFor outlives the table's one-second expiration, so the record is still live after a restart
		if (answer.keepFor) context.expiresAt = Date.now() + answer.keepFor;
		return { id, text: answer.text, vector: answer.vector };
	},
});

export class Origin extends Resource {
	static loadAsInstance = false;
	post(target, { id, text, vector, keepFor }) {
		if (text === undefined) answers.delete(id);
		else answers.set(id, { text, vector, keepFor });
		return { calls };
	}
}

export class Stored extends Resource {
	static loadAsInstance = false;
	get(target) {
		const id = target.id;
		const entry = Passage.primaryStore.getEntry(id);
		const vectorIndex = Passage.indices.vector;
		return {
			calls,
			filling: Passage.primaryStore.hasLock(id),
			row: entry && { version: entry.version, expiresAt: entry.expiresAt, text: entry.value?.text ?? null },
			vectorMapping: vectorIndex.getSync(id),
			vectorReadiness: vectorIndex.customIndex.derivedHost.readiness().state,
		};
	}
}
