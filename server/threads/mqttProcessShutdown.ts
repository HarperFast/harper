import { broadcastWithAcknowledgement } from './manageThreads.ts';
import { ITC_EVENT_TYPES } from '../../utility/hdbTerms.ts';
import { warn } from '../../utility/logging/harper_logger.ts';
import { threadId } from 'node:worker_threads';

type Phase = (deadline: number) => Promise<unknown>;
let prepare: Phase, close: Phase;
let shuttingDown: Promise<void>;
let requestedBeforeRegistration: { deadline: number; closeSockets: boolean } | undefined;

export function registerMqttProcessDrain(prepareWills: Phase, closeClients: Phase) {
	prepare = prepareWills;
	close = closeClients;
	const requested = requestedBeforeRegistration;
	requestedBeforeRegistration = undefined;
	if (requested)
		drainMqttInThread(requested.deadline, requested.closeSockets).catch((error) =>
			warn('Failed to drain MQTT wills before process exit', error)
		);
}

export function resetMqttProcessDrainForTests() {
	prepare = close = requestedBeforeRegistration = undefined;
}

export async function drainMqttInThread(deadline: number, closeSockets: boolean) {
	const phase = closeSockets ? close : prepare;
	if (!phase)
		requestedBeforeRegistration = {
			deadline,
			closeSockets: closeSockets || Boolean(requestedBeforeRegistration?.closeSockets),
		};
	await phase?.(deadline);
}

// All MQTT workers finish publishing while every peer transport and subscriber socket is still available.
export function drainMqttBeforeProcessExit(exitDeadline = Date.now() + 5500) {
	return (shuttingDown ??= (async () => {
		const deadline = Math.min(exitDeadline, Date.now() + 5000);
		for (const closeSockets of [false, true]) {
			const remaining = Math.max(0, Math.min(exitDeadline, deadline + (closeSockets ? 500 : 0)) - Date.now());
			let timer: NodeJS.Timeout;
			try {
				await Promise.race([
					Promise.all([
						drainMqttInThread(deadline, closeSockets),
						broadcastWithAcknowledgement(
							{
								type: ITC_EVENT_TYPES.DRAIN_MQTT_WILLS,
								message: { deadline, closeSockets, originator: threadId },
							},
							Math.max(1, remaining)
						),
					]),
					new Promise<void>((resolve) => {
						timer = setTimeout(() => {
							warn('Timed out draining MQTT wills before process exit');
							resolve();
						}, remaining);
					}),
				]);
			} catch (error) {
				warn('Failed to drain MQTT wills before process exit', error);
			} finally {
				clearTimeout(timer);
			}
		}
	})());
}
