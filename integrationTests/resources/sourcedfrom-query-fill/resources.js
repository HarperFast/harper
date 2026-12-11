const { Node } = tables;

// one worker thread, so the calls counted here are every call the source gets
const origin = new Map([
	['11', { id: '11', name: 'root' }],
	['12', { id: '12', name: 'by query', parentId: '11' }],
	['21', { id: '21', name: 'by GraphQL', parentId: '22' }],
	['22', { id: '22', name: 'parent of 21' }],
]);
let calls = [];

Node.sourcedFrom({
	get(id) {
		calls.push(id);
		return origin.get(id);
	},
});

export class Origin extends Resource {
	static loadAsInstance = false;
	get() {
		return { calls };
	}
}
