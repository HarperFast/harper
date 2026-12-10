/**
 * Cross-Thread Component Status Collection
 *
 * This module handles collecting component status information from all worker threads
 * and aggregating it into a unified view.
 */

import { isMainThread } from 'node:worker_threads';
import { sendItcEvent } from '../../server/threads/itc.ts';
import {
	getWorkerIndex,
	onMessageByType,
	getEligibleBroadcastRecipientThreadIds,
} from '../../server/threads/manageThreads.ts';
import { ITC_EVENT_TYPES } from '../../utility/hdbTerms.ts';
import { loggerWithTag } from '../../utility/logging/logger.ts';
import { ComponentStatusRegistry } from './ComponentStatusRegistry.ts';
import {
	type ComponentStatusSummary,
	type WorkerComponentStatuses,
	type AggregatedComponentStatus,
	type ComponentStatusLevel,
	COMPONENT_STATUS_LEVELS,
	STATUS_PRIORITY,
	type ComponentStatusAbnormality,
} from './types.ts';
import { ITCError } from './errors.ts';

const logger = loggerWithTag('componentStatus.crossThread');
const THREAD_IDENTITY_SEPARATOR = '#thread-';

function parseStatusKey(statusKey: string): {
	componentName: string;
	threadLabel: string;
	publicNameWithThread: string;
} {
	const atIndex = statusKey.lastIndexOf('@');
	if (atIndex <= 0) {
		return {
			componentName: statusKey,
			threadLabel: '',
			publicNameWithThread: statusKey,
		};
	}
	const identityIndex = statusKey.indexOf(THREAD_IDENTITY_SEPARATOR, atIndex + 1);
	const publicNameWithThread = identityIndex === -1 ? statusKey : statusKey.substring(0, identityIndex);
	return {
		componentName: publicNameWithThread.substring(0, atIndex),
		threadLabel: publicNameWithThread.substring(atIndex + 1),
		publicNameWithThread,
	};
}

/**
 * CrossThreadStatusCollector Class
 * Handles collection of component status from all worker threads
 */
export class CrossThreadStatusCollector {
	private awaitingResponses = new Map<number, Map<number, WorkerComponentStatuses>>();
	private responseCheckers = new Map<number, () => void>();
	private nextRequestId = 1;
	private listenerAttached = false;
	private readonly timeout: number;
	private cleanupTimer: NodeJS.Timeout | null = null;

	constructor(timeoutMs: number = 5000) {
		this.timeout = timeoutMs;
	}

	/**
	 * Attach the message listener for cross-thread responses
	 * This is done once per collector instance to avoid duplicate listeners
	 */
	private attachListener(): void {
		if (this.listenerAttached) {
			return;
		}

		onMessageByType(ITC_EVENT_TYPES.COMPONENT_STATUS_RESPONSE, ({ message }: any) => {
			const workerLabel = message.isMainThread ? 'main' : `worker-${message.workerIndex}`;
			logger.trace?.('Received component status response from %s, with requestId: %d', workerLabel, message.requestId);

			// Find the pending request by requestId
			const pendingResponses = this.awaitingResponses.get(message.requestId);
			if (pendingResponses && typeof message.threadId === 'number') {
				pendingResponses.set(message.threadId, {
					threadId: message.threadId,
					workerIndex: message.workerIndex,
					isMainThread: message.isMainThread || false,
					statuses: message.statuses || [],
				});

				// Check if we've received all expected responses
				const checkComplete = this.responseCheckers.get(message.requestId);
				if (checkComplete) {
					checkComplete();
				}
			}
		});

		this.listenerAttached = true;
	}

	/**
	 * Safety-net cleanup of stale requests. Each collect() call also has its own 5s
	 * timeout that deletes its requestId on completion or timeout, so this should
	 * normally never find anything to reap — it exists to defend against a missed
	 * cleanup path (e.g., a thrown exception between awaitingResponses.set and the
	 * timeout being armed).
	 */
	private scheduleCleanup(): void {
		// Clear any existing timer
		if (this.cleanupTimer) {
			clearTimeout(this.cleanupTimer);
		}

		// Schedule cleanup in 30 seconds if there are pending requests or checkers
		if (this.awaitingResponses.size > 0 || this.responseCheckers.size > 0) {
			this.cleanupTimer = setTimeout(() => {
				const staleResponses = this.awaitingResponses.size;
				const staleCheckers = this.responseCheckers.size;
				if (staleResponses > 0 || staleCheckers > 0) {
					logger.debug?.(
						`Cleaning up ${staleResponses} stale pending requests, ${staleCheckers} stale response checkers`
					);
					this.awaitingResponses.clear();
					this.responseCheckers.clear();
				}
				this.cleanupTimer = null;
			}, 30000);
		}
	}

	/**
	 * Collect component status information from all threads
	 * Returns a Map with component names namespaced by worker index
	 */
	public async collect(registry: ComponentStatusRegistry): Promise<Map<string, ComponentStatusSummary>> {
		return (await this.collectReport(registry)).statuses;
	}

	/**
	 * Like collect(), and also says whether every expected thread answered: a timeout or a failed
	 * broadcast resolves with the answers that did arrive, or with this thread's statuses alone.
	 */
	public async collectReport(
		registry: ComponentStatusRegistry
	): Promise<{ statuses: Map<string, ComponentStatusSummary>; complete: boolean }> {
		let timedOut = false;
		try {
			// Ensure listener is attached
			this.attachListener();

			// Reset cleanup timer on each collect call
			this.scheduleCleanup();

			// Generate unique request ID and set up response collection
			const requestId = this.nextRequestId++;
			const responses = new Map<number, WorkerComponentStatuses>();
			this.awaitingResponses.set(requestId, responses);

			const expectedThreadIds = getEligibleBroadcastRecipientThreadIds();

			// Set up response collection with timeout
			const responsePromise = new Promise<Array<WorkerComponentStatuses>>((resolve, reject) => {
				let resolved = false;

				// Check if we've received all expected responses
				const checkComplete = () => {
					const collectedResponses = this.awaitingResponses.get(requestId);
					if (!collectedResponses || resolved) return;
					for (const threadId of expectedThreadIds) {
						if (!collectedResponses.has(threadId)) return;
					}
					resolved = true;
					cleanup();
					logger.trace?.(`Collected all ${collectedResponses.size} expected responses for request ${requestId}`);
					resolve([...collectedResponses.values()]);
				};

				// Set up timeout as fallback
				const timeoutHandle = setTimeout(() => {
					if (!resolved) {
						resolved = true;
						timedOut = true;
						const collectedResponses = this.awaitingResponses.get(requestId) || new Map();
						this.awaitingResponses.delete(requestId);
						// Log timeout with diagnostic info
						logger.debug?.(
							`Collection timeout for request ${requestId}: collected ${collectedResponses.size}/${expectedThreadIds.size} responses`
						);
						// Resolve with whatever we've collected so far
						resolve([...collectedResponses.values()]);
					}
				}, this.timeout);

				// Ensure cleanup happens no matter what
				const cleanup = () => {
					this.awaitingResponses.delete(requestId);
					clearTimeout(timeoutHandle);
				};

				// Store check function for this request
				this.responseCheckers.set(requestId, checkComplete);

				// Broadcast to ALL threads
				sendItcEvent({
					type: ITC_EVENT_TYPES.COMPONENT_STATUS_REQUEST,
					message: { requestId },
				})
					.then(() => {
						// Request sent successfully, check if we already have all responses
						checkComplete();
					})
					.catch((error: Error) => {
						resolved = true;
						cleanup();
						this.responseCheckers.delete(requestId);
						reject(new ITCError('sendItcEvent', error));
					});
			});

			// Get the collected responses for this request
			const collectedResponses = await responsePromise;

			// Clean up response checker
			this.responseCheckers.delete(requestId);

			// Aggregate responses from all threads, starting with the local thread's status
			const aggregatedStatuses = this.getLocalStatusOnly(registry);

			// Add responses from other threads
			for (const response of collectedResponses) {
				const threadLabel = response.isMainThread ? 'main' : `worker-${response.workerIndex}`;
				for (const [name, status] of response.statuses) {
					this.setThreadStatus(aggregatedStatuses, name, threadLabel, status, response.workerIndex, response.threadId);
				}
			}

			logger.debug?.(`Collected component status from ${collectedResponses.length + 1} threads (including local)`);
			return { statuses: aggregatedStatuses, complete: !timedOut };
		} catch (error) {
			if (error instanceof ITCError) {
				logger.error?.(`ITC failure during component status collection: ${error.message}`);
			} else {
				logger.warn?.('Failed to collect component status from all threads:', error);
			}

			// Log diagnostic information
			logger.debug?.(
				`Collection failed for request. Error: ${error instanceof Error ? error.message : 'Unknown error'}`
			);

			// Fallback to local status only
			return { statuses: this.getLocalStatusOnly(registry), complete: false };
		}
	}

	private setThreadStatus(
		statuses: Map<string, ComponentStatusSummary>,
		name: string,
		threadLabel: string,
		status: ComponentStatusSummary,
		workerIndex: number | undefined,
		threadId?: number
	): void {
		const baseKey = `${name}@${threadLabel}`;
		let key = baseKey;
		if (statuses.has(baseKey)) {
			if (threadId === undefined) throw new Error(`Physical thread identity is required for duplicate ${baseKey}`);
			key += `${THREAD_IDENTITY_SEPARATOR}${threadId}`;
		}
		statuses.set(key, {
			...status,
			workerIndex,
		});
	}

	/**
	 * Get status from local thread only (fallback when cross-thread collection fails)
	 */
	private getLocalStatusOnly(
		registry: ComponentStatusRegistry,
		onMainThread: boolean = isMainThread
	): Map<string, ComponentStatusSummary> {
		const localStatuses = registry.getAllStatuses();
		const fallbackStatuses = new Map<string, ComponentStatusSummary>();
		const localWorkerIndex = onMainThread ? undefined : getWorkerIndex();
		const localThreadLabel = onMainThread ? 'main' : `worker-${localWorkerIndex}`;

		for (const [name, status] of localStatuses) {
			this.setThreadStatus(fallbackStatuses, name, localThreadLabel, status, localWorkerIndex);
		}
		return fallbackStatuses;
	}

	/**
	 * Clean up any pending requests and timers (useful for testing)
	 */
	public cleanup(): void {
		this.awaitingResponses.clear();
		this.responseCheckers.clear();
		if (this.cleanupTimer) {
			clearTimeout(this.cleanupTimer);
			this.cleanupTimer = null;
		}
	}
}

// countMain: whether the main thread serves requests (`threads.count: 0`). Otherwise the HTTP workers run
// the same env gates and application loads and serve the traffic, and a replaced worker takes its
// failures with it, whereas main keeps what it recorded until it next reloads the application, which
// restarting the workers does not do. A failure main records for a worker that cannot report it, such as a
// dedicated worker that never started, counts either way.
export function failedLoads(threadStatuses: Map<string, ComponentStatusSummary>, countMain = true): string[] {
	const failed = new Set<string>();
	for (const [statusKey, status] of threadStatuses) {
		if (!status.loadFailed) continue;
		const { componentName, threadLabel } = parseStatusKey(statusKey);
		if (countMain || threadLabel !== 'main' || status.loadFailedOnWorker) failed.add(componentName);
	}
	return [...failed];
}

/**
 * StatusAggregator Class
 * Handles aggregation of component statuses from multiple threads
 */
export class StatusAggregator {
	/**
	 * Aggregate component statuses from multiple threads into aggregated view
	 */
	public static aggregate(allStatuses: Map<string, ComponentStatusSummary>): Map<string, AggregatedComponentStatus> {
		const aggregatedMap = new Map<string, AggregatedComponentStatus>();

		// Group statuses by component name (without thread suffix)
		const componentGroups = new Map<string, Array<[string, ComponentStatusSummary]>>();

		for (const [nameWithThread, status] of allStatuses) {
			const { componentName } = parseStatusKey(nameWithThread);

			let group = componentGroups.get(componentName);
			if (!group) {
				group = [];
				componentGroups.set(componentName, group);
			}
			group.push([nameWithThread, status]);
		}

		// Process each component group
		for (const [componentName, statusEntries] of componentGroups) {
			const aggregated = this.aggregateComponentGroup(componentName, statusEntries);
			aggregatedMap.set(componentName, aggregated);
		}

		return aggregatedMap;
	}

	/**
	 * Aggregate status entries for a single component across threads
	 */
	private static aggregateComponentGroup(
		componentName: string,
		statusEntries: Array<[string, ComponentStatusSummary]>
	): AggregatedComponentStatus {
		const lastCheckedTimes: AggregatedComponentStatus['lastChecked'] = {
			workers: {},
		};
		let highestPriorityIndex = Infinity;
		let mostRecentCheckTime = 0;
		let latestMessage: string | undefined;
		let error: Error | string | undefined;
		let loadedAt: number | undefined;
		let source: ComponentStatusSummary['source'];
		let totalOccurrenceCount = 0;
		const statusCounts = new Map<ComponentStatusLevel, number>();
		const abnormalities = new Map<string, ComponentStatusAbnormality>();

		// Analyze all instances of this component
		for (const [nameWithThread, status] of statusEntries) {
			const { threadLabel } = parseStatusKey(nameWithThread);

			// Convert lastChecked to ms since epoch
			const checkTime =
				status.lastChecked instanceof Date ? status.lastChecked.getTime() : new Date(status.lastChecked).getTime();

			// Store the last checked time based on thread label
			if (threadLabel === 'main') {
				lastCheckedTimes.main = checkTime;
			} else if (threadLabel && threadLabel.startsWith('worker-')) {
				const workerIndex = parseInt(threadLabel.substring(7)); // 'worker-'.length = 7
				if (!isNaN(workerIndex)) {
					lastCheckedTimes.workers[workerIndex] = Math.max(lastCheckedTimes.workers[workerIndex] ?? 0, checkTime);
				}
			}

			if (status.loadedAt) loadedAt = Math.max(loadedAt ?? 0, new Date(status.loadedAt).getTime());

			// Track status counts
			statusCounts.set(status.status, (statusCounts.get(status.status) || 0) + 1);

			// Pair latestMessage and error from the highest-priority, most-recent non-healthy entry
			if (status.status !== COMPONENT_STATUS_LEVELS.HEALTHY && (status.message || status.error !== undefined)) {
				const priorityIndex = STATUS_PRIORITY.indexOf(status.status);
				if (
					priorityIndex < highestPriorityIndex ||
					(priorityIndex === highestPriorityIndex && checkTime > mostRecentCheckTime)
				) {
					highestPriorityIndex = priorityIndex;
					mostRecentCheckTime = checkTime;
					latestMessage = status.message;
					error = status.error;
				}
			}

			if (status.source) source = status.source;
			if (status.occurrenceCount) totalOccurrenceCount += status.occurrenceCount;
		}

		// Determine overall status (priority: error > warning > loading > unknown > healthy)
		const determinedStatus = this.determineOverallStatus(statusCounts);

		// Check for abnormalities (inconsistent statuses across threads)
		const uniqueStatuses = Array.from(statusCounts.keys());
		if (uniqueStatuses.length > 1) {
			// There are inconsistencies - populate abnormalities
			for (const [nameWithThread, status] of statusEntries) {
				if (status.status !== determinedStatus) {
					const { publicNameWithThread } = parseStatusKey(nameWithThread);
					const existing = abnormalities.get(publicNameWithThread);
					if (existing && STATUS_PRIORITY.indexOf(existing.status) <= STATUS_PRIORITY.indexOf(status.status)) {
						continue;
					}
					abnormalities.set(publicNameWithThread, {
						workerIndex: status.workerIndex !== undefined ? status.workerIndex : -1,
						status: status.status,
						message: status.message,
						error: status.error,
					});
				}
			}
		}

		// Create aggregated status
		const aggregatedStatus: AggregatedComponentStatus = {
			componentName,
			status: determinedStatus,
			lastChecked: lastCheckedTimes,
			latestMessage,
			error,
			source,
			occurrenceCount: totalOccurrenceCount || undefined,
		};
		if (loadedAt !== undefined) aggregatedStatus.loadedAt = loadedAt;

		// Only add abnormalities if there are any
		if (abnormalities.size > 0) {
			aggregatedStatus.abnormalities = abnormalities;
		}

		return aggregatedStatus;
	}

	/**
	 * Determine overall status based on priority
	 */
	private static determineOverallStatus(statusCounts: Map<ComponentStatusLevel, number>): ComponentStatusLevel {
		for (const priorityStatus of STATUS_PRIORITY) {
			if (statusCounts.has(priorityStatus) && statusCounts.get(priorityStatus)! > 0) {
				return priorityStatus;
			}
		}

		return COMPONENT_STATUS_LEVELS.UNKNOWN;
	}
}

// Create singleton instances with configurable timeout
const TIMEOUT_MS = parseInt(process.env.COMPONENT_STATUS_TIMEOUT || '5000');
export const crossThreadCollector = new CrossThreadStatusCollector(TIMEOUT_MS);
