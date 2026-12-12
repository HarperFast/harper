// A resume endpoint: the client names the position it holds, and is sent whole transactions from there.
export class Changes extends tables.Item {
	static loadAsInstance = false;
	connect(target) {
		return super.subscribe({ isCollection: true, startTime: Number(target.get('since')), wholeTransactions: true });
	}
}
