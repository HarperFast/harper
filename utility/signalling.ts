('use strict');

import * as hdbTerms from './hdbTerms.ts';
import hdbLogger from '../utility/logging/harper_logger.ts';
import ITCEventObject from '../server/itc/utility/ITCEventObject.js';
import { getServerItcHandlers, sendItcEvent, sendItcEventStrict } from '../server/threads/itc.ts';

// start() runs synchronously, as a direct call would, so the local handler starts in the caller's
// turn; only its synchronous throw is turned into a rejection.
function settleable(start: () => unknown): Promise<unknown> {
	try {
		return Promise.resolve(start());
	} catch (error) {
		return Promise.reject(error);
	}
}

// Await BOTH the local handler and the cross-worker broadcast. The local handler is what
// rebuilds THIS thread's cache; firing it un-awaited let the originating worker return success
// before its own cache caught up, so the next request it served observed stale state even though
// the op awaited propagation to the other workers — the originator half of #1497. On the
// concurrent path, a strict broadcast's failure (the restore close barrier, which the catch below
// rethrows) is raised without waiting for a stalled local drain. Destructive abort/completion can
// order peers first so the local admission fence remains in place until remote workers have
// processed the same transition; later rounds reach a worker that joined during the first one,
// which would otherwise keep its inherited fence, so they run even if the local handler failed.
export async function signalSchemaChange(
	message: any,
	{
		peersFirst = false,
		includeJobWorkers = false,
		peerRounds = 1,
	}: { peersFirst?: boolean; includeJobWorkers?: boolean | 'active'; peerRounds?: number } = {}
) {
	let peerLeg: Promise<unknown> | undefined;
	try {
		hdbLogger.debug('signalSchemaChange called with message:', message);
		const itcEventSchema = new ITCEventObject(hdbTerms.ITC_EVENT_TYPES.SCHEMA, message);
		if (peersFirst) {
			await sendItcEvent(itcEventSchema, includeJobWorkers);
			const localFailure = await settleable(() => getServerItcHandlers().default.schema(itcEventSchema)).then(
				() => undefined,
				(error) => ({ error })
			);
			for (let round = 1; round < peerRounds; round++) {
				await new Promise(setImmediate);
				await sendItcEvent(itcEventSchema, includeJobWorkers);
			}
			if (localFailure) throw localFailure.error;
		} else {
			const localLeg = settleable(() => getServerItcHandlers().default.schema(itcEventSchema));
			peerLeg = settleable(() => sendItcEvent(itcEventSchema, includeJobWorkers));
			await Promise.all([localLeg, peerLeg]);
		}
	} catch (err) {
		hdbLogger.error(err);
		if (message?.operation === hdbTerms.OPERATIONS_ENUM.RESTORE_BACKUP && message.restorePhase === 'close') {
			throw err;
		}
		// The caller was told the change propagated, so a local failure still waits for the peers.
		await peerLeg?.catch((peerError) => {
			if (peerError !== err) hdbLogger.error(peerError);
		});
	}
}

/** Prepare peer workers for destructive DDL without applying the completion event locally. */
export async function signalSchemaChangeToPeers(message: any): Promise<void> {
	hdbLogger.debug('signalSchemaChangeToPeers called with message:', message);
	const itcEventSchema = new ITCEventObject(hdbTerms.ITC_EVENT_TYPES.SCHEMA, message);
	// Commit draining can consume 120 seconds and native derived-index shutdown another 70. The
	// extra round closes the topology race: after the main thread installs the preparation fence, any
	// worker started during round one inherits it and is present for round two.
	for (let round = 0; round < 2; round++) {
		await sendItcEventStrict(itcEventSchema, 210_000, true);
		if (round === 0) await new Promise(setImmediate);
	}
}

/**
 * Notify local listeners that JS resources have just been registered (resources.js loaded). This is
 * deliberately local-only — no ITC broadcast — because every worker registers its own JS resources,
 * so the dependent rebuild (MCP application tools) belongs in the worker where the registration
 * happened. See `resourceHandler` in server/itc/serverHandlers.js and issue #1448.
 */
export function signalResourcesRegistered() {
	try {
		getServerItcHandlers().resourceHandler();
	} catch (err) {
		hdbLogger.error(err);
	}
}
