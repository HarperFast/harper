import { CLONE_QUERY, RequestTarget } from 'harper';
import { threadId } from 'node:worker_threads';

const employeeSelect = () => ['id', 'name', { name: 'department', select: ['id', 'label', 'secret'] }];
const ROOTS = {};

function reportWorker(context) {
	context.responseHeaders?.set('x-worker', String(threadId));
}

function sharedSearchRoot(key) {
	const root = { conditions: [{ attribute: 'id', value: 'e1' }], select: employeeSelect(), checkPermission: true };
	ROOTS[key] = root;
	return class extends Resource {
		static loadAsInstance = false;
		get() {
			reportWorker(this.getContext());
			return tables.ReuseEmployee.search(root, this.getContext());
		}
	};
}
export class SearchBroadFirst extends sharedSearchRoot('SearchBroadFirst') {}
export class SearchRestrictedFirst extends sharedSearchRoot('SearchRestrictedFirst') {}
export class SearchAcrossWorkers extends sharedSearchRoot('SearchAcrossWorkers') {}

function sharedGetRoot(key) {
	const root = { id: undefined, select: employeeSelect(), checkPermission: true };
	ROOTS[key] = root;
	return class extends Resource {
		static loadAsInstance = false;
		get(target) {
			root.id = target.id;
			return tables.ReuseEmployee.get(root, this.getContext());
		}
	};
}
export class GetBroadFirst extends sharedGetRoot('GetBroadFirst') {}
export class GetRestrictedFirst extends sharedGetRoot('GetRestrictedFirst') {}

function forwardedSearch(copy) {
	return class extends tables.ReuseEmployee {
		search(target) {
			const query = copy ? { ...target } : target;
			query.checkPermission = true;
			return tables.ReuseEmployee.search(query, this.getContext());
		}
	};
}
export class ForwardedQuery extends forwardedSearch(false) {}
export class ForwardedSpread extends forwardedSearch(true) {}

export class ForwardedBroader extends tables.ReuseEmployee {
	get(target) {
		const user = {
			role: { permission: { data: { tables: { ReuseEmployee: { read: true }, ReuseDepartment: { read: true } } } } },
		};
		return tables.ReuseEmployee.get({ ...target, checkPermission: true }, { ...this.getContext(), user });
	}
}

export class SearchFreshRoot extends Resource {
	static loadAsInstance = false;
	get() {
		return tables.ReuseEmployee.search(
			{ conditions: [{ attribute: 'id', value: 'e1' }], select: employeeSelect(), checkPermission: true },
			this.getContext()
		);
	}
}

class HelperQuery {
	#recordId = 'e1';
	conditions = [];
	select = employeeSelect();
	checkPermission = true;
	restrict = () => {
		if (this === helperTemplate) throw new Error('admission used the shared query');
		this.conditions.push({ attribute: 'id', value: this.#recordId });
	};
	[CLONE_QUERY]() {
		return new HelperQuery();
	}
}
const helperTemplate = new HelperQuery();
class HelperEmployee extends tables.ReuseEmployee {
	allowRead(user, target, context) {
		target.restrict();
		return super.allowRead(user, target, context);
	}
}
export class ClonedHelpers extends Resource {
	static loadAsInstance = false;
	async get() {
		const records = [];
		for await (const record of HelperEmployee.search(helperTemplate, this.getContext())) records.push(record);
		if (helperTemplate.conditions.length !== 0) throw new Error('shared helper conditions changed');
		return records;
	}
}

class AccessorQuery extends HelperQuery {
	#select;
	constructor() {
		super();
		delete this.select;
		this.#select = employeeSelect();
	}
	get select() {
		return this.#select;
	}
	set select(value) {
		this.#select = value;
	}
	[CLONE_QUERY]() {
		return new AccessorQuery();
	}
}
const accessorTemplate = new AccessorQuery();
export class AccessorHelpers extends Resource {
	static loadAsInstance = false;
	async get() {
		const records = [];
		for await (const record of HelperEmployee.search(accessorTemplate, this.getContext())) records.push(record);
		if (accessorTemplate.conditions.length !== 0 || accessorTemplate.select[2].select.length !== 3)
			throw new Error('shared accessor query changed');
		return records;
	}
}

const appendTemplate = new RequestTarget('/');
appendTemplate.conditions = [{ attribute: 'name', value: 'Ada' }];
appendTemplate.select = employeeSelect();
appendTemplate.checkPermission = true;
class AppendEmployee extends tables.ReuseEmployee {
	allowRead(user, target, context) {
		target.append('id', 'e1');
		return super.allowRead(user, target, context);
	}
}
export class AppendHelpers extends Resource {
	static loadAsInstance = false;
	async get() {
		const records = [];
		for await (const record of AppendEmployee.search(appendTemplate, this.getContext())) records.push(record);
		if (appendTemplate.conditions.length !== 1 || appendTemplate.size !== 0)
			throw new Error('shared append query changed');
		return records;
	}
}

const MCP_SELECTORS = new Map();
export class SelectorDocs extends Resource {
	static mcpResources = [
		{
			uriTemplate: 'selectors:///{permission}/{ownership}/{order}',
			name: 'delegated selector projection',
			description: 'Read a relationship with a reusable nested selector under the MCP session user',
			mimeType: 'application/json',
			method: 'readSelector',
		},
	];
	async readSelector({ permission, ownership, order }, context) {
		const key = `${permission}/${ownership}/${order}`;
		let select = MCP_SELECTORS.get(key);
		if (!select) MCP_SELECTORS.set(key, (select = employeeSelect()));
		const record = await tables.ReuseEmployee.get({
			id: 'e1',
			select: ownership === 'cloned' ? structuredClone(select) : select,
			checkPermission: permission === 'object' ? context.user.role.permission : true,
		});
		const symbols = [select, select[2]].map((value) => Object.getOwnPropertySymbols(value).map(String));
		return { text: JSON.stringify({ record, select, symbols }), mimeType: 'application/json' };
	}
}

const INTERNAL_SELECT = employeeSelect();
export class SharedSelectorCard extends tables.ReuseEmployee {
	static loadAsInstance = false;
	get(target) {
		target.select = INTERNAL_SELECT;
		return super.get(target);
	}
}
export class TrustedRead extends Resource {
	static loadAsInstance = false;
	async get() {
		if (!this.getContext()?.user?.role?.permission?.super_user)
			throw Object.assign(new Error('super user only'), { statusCode: 403 });
		const record = await tables.ReuseEmployee.get({ id: 'e1', select: INTERNAL_SELECT });
		return JSON.parse(JSON.stringify(record));
	}
}

export class RootState extends Resource {
	static loadAsInstance = false;
	get() {
		if (!this.getContext()?.user?.role?.permission?.super_user)
			throw Object.assign(new Error('super user only'), { statusCode: 403 });
		const state = {};
		for (const [key, root] of Object.entries(ROOTS)) {
			state[key] = {
				checkPermission: root.checkPermission,
				select: JSON.parse(JSON.stringify(root.select)),
				symbols: Object.getOwnPropertySymbols(root).map(String),
			};
		}
		state.INTERNAL_SELECT = { select: JSON.parse(JSON.stringify(INTERNAL_SELECT)) };
		return state;
	}
}

let sourceReads = 0;
tables.ReuseCachedLabel.sourcedFrom({
	get(id) {
		sourceReads++;
		return { id, label: `label ${id}`, secret: `secret ${id}` };
	},
});
export class CachedLabelView extends Resource {
	allowRead() {
		return true;
	}
	get(target) {
		target.checkPermission = true;
		return tables.ReuseCachedLabel.get(target, this.getContext());
	}
}
export class CachedLabelSourceReads extends Resource {
	static loadAsInstance = false;
	get() {
		return { sourceReads };
	}
}

const graphqlAdmissionTargets = new WeakSet();
export class GraphQLOwnedRoot extends Resource {
	static directURLMapping = true;
	static search(target, context) {
		graphqlAdmissionTargets.add(target);
		return super.search(target, context);
	}
	allowRead(_user, target) {
		return graphqlAdmissionTargets.has(target);
	}
	search(target) {
		return [{ id: 'owned', mappedId: target.id ?? null, plain: Object.getPrototypeOf(target) === Object.prototype }];
	}
}
