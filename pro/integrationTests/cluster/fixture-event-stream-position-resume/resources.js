import { Resource, databases } from 'harper';

const COPY_CURSOR = Symbol.for('copyCursor');

export class CopyState extends Resource {
	static loadAsInstance = false;
	get() {
		if (!this.getCurrentUser()?.role?.permission?.super_user) {
			throw Object.assign(new Error('CopyState requires a super user'), { statusCode: 403 });
		}
		const { tableId, auditStore, dbisDB } = databases.data.PositionFeed;
		let markerKey = null;
		for (const entry of auditStore.getRange({ start: 1 }))
			if (entry.type === 'reload' && entry.tableId === tableId) markerKey = entry.txnLogKey;
		const cursors = [...dbisDB.getRange({ start: COPY_CURSOR, end: [COPY_CURSOR, Buffer.from([0xff])] })];
		return { markerKey, resumable: cursors.length > 0 };
	}
}
