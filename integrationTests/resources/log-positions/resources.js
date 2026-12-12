import { LogPositionUnusableError, ResumeHistoryUnavailableError, transaction } from 'harper';

const published = [];
let publisher;

const toObject = (vector) => ({ ...vector, positions: Object.fromEntries(vector.positions) });
const fromObject = (vector) => vector && { ...vector, positions: new Map(Object.entries(vector.positions)) };

export class Publisher extends Resource {
	static loadAsInstance = false;
	async post() {
		publisher ??= await tables.Items.subscribe({
			logPositions: true,
			listener: (event) =>
				published.push({
					id: event.id,
					value: event.value?.value,
					logName: event.logName,
					logPosition: event.logPosition,
				}),
		});
		return { started: true };
	}
	get() {
		return published;
	}
}

export class Heads extends Resource {
	static loadAsInstance = false;
	get() {
		return toObject(tables.Items.getLogHeads());
	}
}

export class Replay extends Resource {
	static loadAsInstance = false;
	post(_target, { from, through, id }) {
		try {
			const result = tables.Items.readLogEvents({ from: fromObject(from), through: fromObject(through), id });
			const events = [];
			for (const event of result)
				events.push({
					id: event.id,
					value: event.value?.value,
					logName: event.logName,
					logPosition: event.logPosition,
				});
			return { events, through: toObject(result.through) };
		} catch (error) {
			if (!(error instanceof LogPositionUnusableError || error instanceof ResumeHistoryUnavailableError)) throw error;
			return { refused: error.name, status: error.statusCode, logs: error.logs && Object.fromEntries(error.logs) };
		}
	}
}

export class Batch extends Resource {
	static loadAsInstance = false;
	post(_target, records) {
		// every record in one transaction
		return transaction(async (txn) => {
			for (const { id, value } of records) await tables.Items.put(id, { id, value }, txn);
			return { written: records.length };
		});
	}
}
