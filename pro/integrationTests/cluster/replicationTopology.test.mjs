/**
 * Cluster test
 *
 */
import { suite, test, before, after } from 'node:test';
import { equal } from 'node:assert';
import { setTimeout as delay } from 'node:timers/promises';
import {
	killHarper,
	startHarper,
	teardownHarper,
	getNextAvailableLoopbackAddress,
} from '@harperfast/integration-testing';
import { join } from 'node:path';
import { assertLegacyAuditHasNoEcho } from './legacyAuditHelpers.mjs';
import { sendOperation, waitForCondition } from './clusterShared.mjs';

process.env.HARPER_INTEGRATION_TEST_INSTALL_SCRIPT = join(
	import.meta.dirname ?? module.path,
	'..',
	'..',
	'..',
	'dist',
	'pro',
	'bin',
	'harper.js'
);

const NODE_COUNT = 4;
// Build the harper config for a node. Captured as a function (not a constant) so a
// restart (`startHarper({ name: ctx.name, harper: ctx.nodes[i] }, nodeStartOptions(node))`) reuses the
// same `replication.databases` filter the node was originally started with. Without
// this, the restart call passed no `options.config`, which set HARPER_SET_CONFIG to
// `{}` and the env-config layer then *deletes* the previously-set replication settings
// (handleDeletions in core/config/harperConfigEnvVars.ts) — so the restarted node lost
// `databases: ['data']`, tried to bring up `db: system` replication to its peers, and
// every peer rejected those connections with `Access to database "system" is not
// permitted`. Symptoms: ECONNRESET to the bridged legacy v4 peer, and data not
// replicating because the restarted central node never opened a `db: data` connection.
function nodeStartOptions(node) {
	return {
		config: {
			analytics: {
				// turn off analytics, it is too noisy and gets in the way
				aggregatePeriod: -1,
			},
			logging: {
				colors: false,
				stdStreams: true,
				console: true,
			},
			replication: {
				securePort: node.hostname + ':9933',
				databases: ['data'], // don't replicate system/nodes
			},
		},
		/*env: {
			HARPER_NO_FLUSH_ON_EXIT: true, // faster teardown
		},*/
	};
}
suite('Replication Topology', { timeout: 180000 }, (ctx) => {
	before(async () => {
		// start up the nodes
		ctx.nodes = await Promise.all(
			Array(NODE_COUNT)
				.fill(null)
				.map(async () => {
					const nodeCtx = {
						name: ctx.name,
						harper: {
							hostname: await getNextAvailableLoopbackAddress(),
						},
					};
					await startHarper(nodeCtx, nodeStartOptions(nodeCtx.harper));
					console.log(
						'finished setting up node: ',
						nodeCtx.harper.dataRootDir.split('/').slice(-2).join(' /'),
						nodeCtx.harper.process.pid
					);
					return nodeCtx.harper;
				})
		);
		// create a table on each node
		await Promise.all(
			ctx.nodes.map(async (node) => {
				await sendOperation(node, {
					operation: 'create_table',
					table: 'test',
					primary_key: 'id',
					attributes: [
						{ name: 'id', type: 'ID' },
						{ name: 'name', type: 'String' },
					],
				});
			})
		);
	});

	after(async () => {
		if (!ctx.nodes) return;
		await Promise.all(
			ctx.nodes.map((node) => {
				return teardownHarper({ harper: node });
			})
		);
		console.log('finished tearing down nodes');
	});

	test('connect nodes', async () => {
		for (let j = 1; j < NODE_COUNT; j++) {
			await sendOperation(ctx.nodes[j], {
				// without replicating the nodes, this should result in a star-topology
				operation: 'add_node',
				rejectUnauthorized: false,
				hostname: ctx.nodes[0].hostname,
				authorization: ctx.nodes[j].admin,
			});
		}
		// wait for the cluster to connect
		let retries = 0;
		do {
			let responses = await Promise.all(
				ctx.nodes.map((node) =>
					sendOperation(node, {
						operation: 'cluster_status',
					})
				)
			);
			if (
				responses.every(
					(response, i) =>
						response.connections.length === (i === 0 ? NODE_COUNT - 1 : 1) && // veryify the star topology
						response.connections.every(
							(connection) =>
								connection.database_sockets.length === 1 &&
								connection.database_sockets.every((socket) => socket.connected)
						)
				)
			) {
				// everyone is connected
				break;
			}
			if (retries++ > 10) {
				console.log('Cluster status in timeout', responses);
				responses = await Promise.all(
					ctx.nodes.map((node) =>
						sendOperation(node, {
							operation: 'search_by_value',
							search_attribute: 'name',
							search_value: '*',
							database: 'system',
							table: 'hdb_nodes',
						})
					)
				);
				console.log('hdb_nodes status in timeout', responses);
				throw new Error('Timed out waiting for cluster to connect');
			}
			await delay(200 * retries);
		} while (true);
		await delay(500);
	});

	test('replicate insert/upsert from node 1', async () => {
		await sendOperation(ctx.nodes[0], {
			operation: 'upsert',
			table: 'test',
			records: [{ id: '1', name: 'test' }],
			replicatedConfirmation: NODE_COUNT - 1,
		});
		let response;
		let retries = 0;
		do {
			await delay(200);
			response = await sendOperation(ctx.nodes[1], {
				operation: 'search_by_id',
				table: 'test',
				get_attributes: ['id', 'name'],
				ids: ['1'],
			});
			if (retries++ > 10) {
				break;
			}
		} while (response.length === 0);
		if (response.length === 0) {
			throw new Error('Node 1 did not replicate insert');
		}
		equal(response.length, 1);
		equal(response[0].name, 'test');
		response = await sendOperation(ctx.nodes[2], {
			operation: 'search_by_id',
			table: 'test',
			get_attributes: ['id', 'name'],
			ids: ['1'],
		});
		equal(response.length, 1);
		equal(response[0].name, 'test');
	});
	const readRecordOne = (i, options) =>
		sendOperation(
			ctx.nodes[i],
			{ operation: 'search_by_id', table: 'test', get_attributes: ['id', 'name'], ids: ['1'] },
			options
		);
	// A leaf's `replicatedConfirmation: 1` is satisfied by the hub alone, so the other leaves apply the
	// relayed write at no bounded time after the write returns.
	const RELAY_BUDGET_MS = 10_000;
	const siblingLeaves = (writer) => ctx.nodes.map((_, i) => i).filter((i) => i !== 0 && i !== writer);
	const remainingRelayBudget = (deadline, i) => {
		const remaining = Math.round(deadline - performance.now());
		if (remaining <= 0) throw new Error(`relay budget of ${RELAY_BUDGET_MS}ms ran out before node ${i} was read`);
		return remaining;
	};
	const readRecordOneWithin = (i, deadline) =>
		readRecordOne(i, { signal: AbortSignal.timeout(remainingRelayBudget(deadline, i)) });
	const waitForRelayedRecordOne = async (i, holds, expectation, deadline) => {
		let lastRead;
		await waitForCondition(
			async (signal) => {
				lastRead = await readRecordOne(i, { signal });
				return holds(lastRead);
			},
			{
				timeoutMs: remainingRelayBudget(deadline, i),
				pollMs: 100,
				description: () =>
					`node ${i} ${ctx.nodes[i].hostname} to ${expectation} (last read: ${JSON.stringify(lastRead)})`,
			}
		);
		return lastRead;
	};
	test('replicate update from node 2', async () => {
		await sendOperation(ctx.nodes[1], {
			operation: 'update',
			table: 'test',
			records: [{ id: '1', name: 'test2' }],
			replicatedConfirmation: 1,
		});
		const relayDeadline = performance.now() + RELAY_BUDGET_MS;
		for (const i of [1, 0]) {
			const response = await readRecordOneWithin(i, relayDeadline);
			equal(response.length, 1);
			equal(response[0].name, 'test2', `node ${i} did not hold the update when it returned`);
		}
		const relayed = await Promise.all(
			siblingLeaves(1).map((i) =>
				waitForRelayedRecordOne(
					i,
					(rows) => rows.length === 1 && rows[0].name === 'test2',
					'hold the relayed update',
					relayDeadline
				)
			)
		);
		for (const response of relayed) {
			equal(response.length, 1);
			equal(response[0].name, 'test2');
		}
	});
	test('replicate delete from node 3', async () => {
		await sendOperation(ctx.nodes[2], {
			operation: 'delete',
			table: 'test',
			ids: ['1'],
			replicatedConfirmation: 1,
		});
		const relayDeadline = performance.now() + RELAY_BUDGET_MS;
		for (const i of [2, 0]) {
			const response = await readRecordOneWithin(i, relayDeadline);
			equal(response.length, 0, `node ${i} still held the record when the delete returned`);
		}
		const relayed = await Promise.all(
			siblingLeaves(2).map((i) =>
				waitForRelayedRecordOne(i, (rows) => rows.length === 0, 'drop the relayed delete', relayDeadline)
			)
		);
		for (const rows of relayed) equal(rows.length, 0);
	});
	test('take down the central node, do writes and verify catchup afterwards', async () => {
		await killHarper({ harper: ctx.nodes[0] });
		await sendOperation(ctx.nodes[1], {
			operation: 'upsert',
			table: 'test',
			records: [{ id: '2', name: 'test while disconnected' }],
		});
		// Reapply the original config on restart — without it, HARPER_SET_CONFIG=`{}`
		// would delete `replication.databases: ['data']` and the restarted node would
		// try to open `db: system` replication to its peers (which they reject).
		ctx.nodes[0] = (await startHarper({ name: ctx.name, harper: ctx.nodes[0] }, nodeStartOptions(ctx.nodes[0]))).harper;
		// A leaf resumes receiving from the restarted hub only when its own outbound socket's next
		// backoff retry fires (ceiling capped at 30 s), so the whole recovery shares one budget of
		// that cap plus delivery — replication/DESIGN.md, "A restarted node's own sockets do not
		// resume its peers' inbound streams".
		const RECOVERY_BUDGET_MS = 35_000;
		const recoveryDeadline = Date.now() + RECOVERY_BUDGET_MS;
		const remainingBudget = () => Math.max(1, recoveryDeadline - Date.now());
		const hubSocketsSeenBy = (status) =>
			status.connections.find((connection) => connection.name === ctx.nodes[0].hostname)?.database_sockets ?? [];
		const describeHubSockets = async (node) => {
			try {
				const status = await sendOperation(
					node,
					{ operation: 'cluster_status' },
					{ signal: AbortSignal.timeout(5000) }
				);
				return JSON.stringify(
					hubSocketsSeenBy(status).map(
						({ database, connected, lastConnectionError, lastLiveness, lastReceivedRemoteTime }) => ({
							database,
							connected,
							lastConnectionError,
							lastLiveness,
							lastReceivedRemoteTime,
						})
					)
				);
			} catch (error) {
				return `status unavailable (${error.message})`;
			}
		};
		const failWithHubSockets = async (i, what, error) =>
			new Error(
				`Node ${i} ${ctx.nodes[i].hostname} ${what} within ${RECOVERY_BUDGET_MS}ms of node 0's restart; node ${i}'s sockets to node 0: ${await describeHubSockets(ctx.nodes[i])}`,
				{ cause: error }
			);
		const waitForRecord = async (i) => {
			try {
				return await waitForCondition(
					async (signal) => {
						const response = await sendOperation(
							ctx.nodes[i],
							{ operation: 'search_by_id', table: 'test', get_attributes: ['id', 'name'], ids: ['2'] },
							{ signal }
						);
						return response.length > 0 && response;
					},
					{ timeoutMs: remainingBudget(), pollMs: 200, description: `node ${i} to hold record 2` }
				);
			} catch (error) {
				throw await failWithHubSockets(i, 'did not receive the record written while node 0 was down', error);
			}
		};
		let response = await waitForRecord(0);
		equal(response.length, 1);
		equal(response[0].name, 'test while disconnected');
		for (let i = 2; i < NODE_COUNT; i++) {
			response = await waitForRecord(i);
			equal(response.length, 1, `Node ${i} did not receive the transitively-replicated record from node 0`);
			equal(response[0].name, 'test while disconnected');
		}
		// Writer node 1 holds its own row, so only its socket shows its inbound stream is back — the
		// next test's `replicatedConfirmation: NODE_COUNT - 1` write needs that from every leaf.
		for (let i = 1; i < NODE_COUNT; i++) {
			try {
				await waitForCondition(
					async (signal) => {
						const sockets = hubSocketsSeenBy(
							await sendOperation(ctx.nodes[i], { operation: 'cluster_status' }, { signal })
						);
						return sockets.length > 0 && sockets.every((socket) => socket.connected);
					},
					{
						timeoutMs: remainingBudget(),
						pollMs: 200,
						description: `node ${i} to reconnect its replication socket to node 0`,
					}
				);
			} catch (error) {
				throw await failWithHubSockets(i, 'did not reconnect its replication socket to node 0', error);
			}
		}
	});
	test('replicate per-record expiration so records evict on receivers', async () => {
		// Create a TTL table — schema replication propagates the table-level
		// expiration to every node so the cleanup scanner is armed everywhere.
		// Records written on node 0 must arrive on every other node carrying
		// their expiresAt metadata so they evict roughly when the sender said
		// they should.
		const TTL_SECONDS = 1;
		await sendOperation(ctx.nodes[0], {
			operation: 'create_table',
			table: 'ttl_test',
			primary_key: 'id',
			expiration: TTL_SECONDS,
			attributes: [
				{ name: 'id', type: 'ID' },
				{ name: 'name', type: 'String' },
			],
		});
		// wait for the table to materialize on every node before we write
		for (let i = 1; i < NODE_COUNT; i++) {
			let retries = 0;
			let described;
			do {
				await delay(100);
				described = await sendOperation(ctx.nodes[i], { operation: 'describe_database' });
			} while (!described?.data?.ttl_test && retries++ < 20);
		}
		// write several records in a single upsert so they share a txn batch on
		// the wire. Past bugs only set the expiresAt metadata for the first
		// record in such a batch, leaving the rest with the receiver's TTL.
		const ttlIds = ['ttl-1', 'ttl-2', 'ttl-3', 'ttl-4'];
		const writtenAt = Date.now();
		await sendOperation(ctx.nodes[0], {
			operation: 'upsert',
			table: 'ttl_test',
			records: ttlIds.map((id) => ({ id, name: 'expires soon' })),
			replicatedConfirmation: NODE_COUNT - 1,
		});
		// the records should be present on every node before TTL elapses
		for (let i = 0; i < NODE_COUNT; i++) {
			let response;
			let retries = 0;
			do {
				await delay(50);
				response = await sendOperation(ctx.nodes[i], {
					operation: 'search_by_id',
					table: 'ttl_test',
					get_attributes: ['id', 'name'],
					ids: ttlIds,
				});
			} while (response.length < ttlIds.length && retries++ < 10);
			equal(
				response.length,
				ttlIds.length,
				`Node ${i} ${ctx.nodes[i].hostname} did not replicate TTL records (got ${response.length})`
			);
		}
		// wait long enough for the sender's expiresAt to pass plus a scan tick.
		// If the receiver's entry metadata is missing expiresAt, records will
		// stick around even after this timeout and the assertion below will fail.
		const elapsed = Date.now() - writtenAt;
		await delay(Math.max(0, TTL_SECONDS * 1000 - elapsed) + 1500);
		for (let i = 0; i < NODE_COUNT; i++) {
			const response = await sendOperation(ctx.nodes[i], {
				operation: 'search_by_id',
				table: 'ttl_test',
				get_attributes: ['id', 'name'],
				ids: ttlIds,
			});
			equal(
				response.length,
				0,
				`Node ${i} ${ctx.nodes[i].hostname} did not evict all replicated records past expiresAt (still has ${response.length})`
			);
		}
	});
	test('Replicate data from a legacy node', async () => {
		const legacyPath = process.env.HARPER_LEGACY_VERSION_PATH;
		if (!legacyPath) return;
		const hostname = await getNextAvailableLoopbackAddress();
		const legacyContext = {
			harper: {
				hostname,
			},
		};
		await startHarper(legacyContext, {
			config: {
				logging: {
					colors: false,
					stdStreams: true,
					console: true,
				},
				replication: {
					securePort: hostname + ':9933',
					databases: ['data'], // don't replicate system/nodes
				},
			},
			env: {
				TC_AGREEMENT: 'yes',
				REPLICATION_HOSTNAME: hostname,
			},
			harperBinPath: join(legacyPath, 'bin', 'harperdb.js'),
		});
		ctx.nodes.push(legacyContext.harper); // make it gets cleaned up
		// load data:
		await sendOperation(legacyContext.harper, {
			operation: 'create_table',
			table: 'test',
			primary_key: 'id',
			attributes: [
				{ name: 'id', type: 'ID' },
				{ name: 'name', type: 'String' },
			],
		});
		await sendOperation(legacyContext.harper, {
			operation: 'upsert',
			table: 'test',
			records: [{ id: 'old-data-1', name: 'old data test' }],
		});
		// Also create a TTL table on the legacy node and write a record that
		// expires shortly. This exercises the cross-version path where the
		// legacy peer is the producer of the audit-log expiresAt metadata.
		// We create the table on the v5 nodes first (matching attributes and
		// expiration) so they each have a cleanup scanner armed; the v4 peer's
		// schema sync will see no attribute changes and leave the v5 TTL config
		// intact. Without this, the v5 receivers inherit the v4 table without
		// the table-level expiration property (v4 does not transmit it) and
		// nothing reaps the records past expiry.
		const LEGACY_TTL_SECONDS = 2;
		await sendOperation(ctx.nodes[0], {
			operation: 'create_table',
			table: 'legacy_ttl',
			primary_key: 'id',
			expiration: LEGACY_TTL_SECONDS,
			attributes: [
				{ name: 'id', type: 'ID' },
				{ name: 'name', type: 'String' },
			],
		});
		// give the v5 cluster a moment to propagate the new table (and its
		// expiration setting) to the rest of the v5 nodes via schema sync.
		await delay(200);
		await sendOperation(legacyContext.harper, {
			operation: 'create_table',
			table: 'legacy_ttl',
			primary_key: 'id',
			expiration: LEGACY_TTL_SECONDS,
			attributes: [
				{ name: 'id', type: 'ID' },
				{ name: 'name', type: 'String' },
			],
		});
		// write several records in a single upsert so they share a txn batch,
		// exercising the case where only the first record in a batch carried
		// the expiresAt metadata on the receiver.
		const legacyTtlIds = ['legacy-ttl-1', 'legacy-ttl-2', 'legacy-ttl-3', 'legacy-ttl-4'];
		const legacyTtlWrittenAt = Date.now();
		await sendOperation(legacyContext.harper, {
			operation: 'upsert',
			table: 'legacy_ttl',
			records: legacyTtlIds.map((id) => ({ id, name: 'legacy expires soon' })),
		});
		await sendOperation(ctx.nodes[0], {
			// connect the central node
			operation: 'add_node',
			rejectUnauthorized: false,
			hostname,
			authorization: ctx.nodes[0].admin,
		});
		let retries = 0;
		let response;
		do {
			response = await sendOperation(ctx.nodes[0], {
				operation: 'cluster_status',
			});
			if (retries++ > 10) {
				break;
			}
			await delay(200 * retries);
		} while (
			!response.connections.some((connection) => connection.name === hostname && connection.database_sockets.length > 0)
		);
		for (let i = 0; i < NODE_COUNT; i++) {
			do {
				response = await sendOperation(ctx.nodes[i], {
					operation: 'search_by_id',
					table: 'test',
					get_attributes: ['id', 'name'],
					ids: ['old-data-1'],
				});
				if (retries++ > 10) {
					break;
				}
				await delay(200 * retries);
			} while (response.length === 0);
			equal(response.length, 1, `Node ${i} ${ctx.nodes[i].hostname} did not replicate data from legacy node`);
			equal(response[0].name, 'old data test');
		}
		// Schema replication carries the legacy_ttl table (including its
		// expiration setting) onto the v5 nodes, which is what arms the cleanup
		// scanner there. Wait for the records to land, then verify they evict
		// at the expiresAt the legacy peer set.
		for (let i = 0; i < NODE_COUNT; i++) {
			retries = 0;
			do {
				response = await sendOperation(ctx.nodes[i], {
					operation: 'search_by_id',
					table: 'legacy_ttl',
					get_attributes: ['id', 'name'],
					ids: legacyTtlIds,
				});
				if (retries++ > 20) break;
				await delay(100);
			} while (response.length < legacyTtlIds.length && Date.now() - legacyTtlWrittenAt < LEGACY_TTL_SECONDS * 1000);
			// it is acceptable for records to have already expired before being
			// observed (test machines can be slow), so we only assert presence if
			// we are still inside the TTL window.
			if (Date.now() - legacyTtlWrittenAt < LEGACY_TTL_SECONDS * 1000) {
				equal(
					response.length,
					legacyTtlIds.length,
					`Node ${i} did not receive all legacy_ttl records before expiry (got ${response.length})`
				);
			}
		}
		const elapsed = Date.now() - legacyTtlWrittenAt;
		await delay(Math.max(0, LEGACY_TTL_SECONDS * 1000 - elapsed) + 2000);
		for (let i = 0; i < NODE_COUNT; i++) {
			response = await sendOperation(ctx.nodes[i], {
				operation: 'search_by_id',
				table: 'legacy_ttl',
				get_attributes: ['id', 'name'],
				ids: legacyTtlIds,
			});
			equal(
				response.length,
				0,
				`Node ${i} ${ctx.nodes[i].hostname} did not evict all legacy-ttl records past expiresAt (still has ${response.length})`
			);
		}
	});
	// The tests below exercise the v4 -> v5 cluster-migration bridge scenario
	// described in the "v4 -> v5 Fabric Cluster Migration Runbook". They build
	// on the legacy node set up by 'Replicate data from a legacy node' above
	// (ctx.nodes[NODE_COUNT]) and run in order: larger-dataset catch-up,
	// bidirectional replication (rollback safety), then bridge teardown last
	// since it removes the legacy peer from the cluster.
	test('Replicate larger v4 dataset across multiple tables', async () => {
		const legacyPath = process.env.HARPER_LEGACY_VERSION_PATH;
		const legacy = ctx.nodes[NODE_COUNT];
		if (!legacyPath || !legacy) return;

		const tables = ['orders', 'users', 'events'];
		const RECORDS_PER_TABLE = 100;
		for (const table of tables) {
			await sendOperation(legacy, {
				operation: 'create_table',
				table,
				primary_key: 'id',
				attributes: [
					{ name: 'id', type: 'ID' },
					{ name: 'name', type: 'String' },
				],
			});
			const records = [];
			for (let i = 0; i < RECORDS_PER_TABLE; i++) {
				records.push({ id: `${table}-${i}`, name: `${table} record ${i}` });
			}
			await sendOperation(legacy, { operation: 'upsert', table, records });
		}

		// Wait for schema replication to land each table on every v5 node.
		// Without this, the search loop below races schema sync and
		// sendOperation throws on the non-200 (table-not-found) response
		// before its retry can take effect.
		for (const table of tables) {
			for (let i = 0; i < NODE_COUNT; i++) {
				let retries = 0;
				let described;
				do {
					await delay(100);
					described = await sendOperation(ctx.nodes[i], { operation: 'describe_database' });
				} while (!described?.data?.[table] && retries++ < 30);
			}
		}

		// All RECORDS_PER_TABLE rows must arrive on every v5 node for every
		// table. Past audit-forwarding bugs only delivered the first record in
		// a multi-record batch, so we assert full counts (not just presence).
		for (const table of tables) {
			for (let i = 0; i < NODE_COUNT; i++) {
				let response;
				let retries = 0;
				do {
					await delay(200);
					response = await sendOperation(ctx.nodes[i], {
						operation: 'search_by_value',
						search_attribute: 'id',
						search_value: '*',
						table,
						get_attributes: ['id', 'name'],
					});
				} while (response.length < RECORDS_PER_TABLE && retries++ < 30);
				equal(
					response.length,
					RECORDS_PER_TABLE,
					`Node ${i} ${ctx.nodes[i].hostname} only has ${response.length}/${RECORDS_PER_TABLE} records in table ${table}`
				);
			}
		}
	});
	test('Bridge teardown: remove_node disconnects legacy v4 node cleanly', async () => {
		const legacyPath = process.env.HARPER_LEGACY_VERSION_PATH;
		const legacy = ctx.nodes[NODE_COUNT];
		if (!legacyPath || !legacy) return;

		// The legacy node was added to ctx.nodes[0] in 'Replicate data from
		// a legacy node', so remove it from there. A v4 node cannot fence its writes, so the removal is forced.
		await sendOperation(ctx.nodes[0], {
			operation: 'remove_node',
			hostname: legacy.hostname,
			force: true,
		});

		// cluster_status on the bridge should no longer list the legacy peer.
		let retries = 0;
		let status;
		do {
			await delay(200);
			status = await sendOperation(ctx.nodes[0], { operation: 'cluster_status' });
		} while (
			status.connections.some((conn) => conn.name === legacy.hostname && conn.database_sockets?.length > 0) &&
			retries++ < 20
		);
		equal(
			status.connections.some((conn) => conn.name === legacy.hostname && conn.database_sockets?.length > 0),
			false,
			'Legacy peer connection still present on bridge after remove_node'
		);

		// v5 mesh must still be intact: a write on one v5 node still
		// propagates to the others. ctx.nodes[2] is a leaf in the star
		// topology, so it only has one peer (the central node) — confirm
		// against that and then poll for transitive arrival at the others.
		await sendOperation(ctx.nodes[2], {
			operation: 'upsert',
			table: 'test',
			records: [{ id: 'post-teardown-1', name: 'written after teardown' }],
			replicatedConfirmation: 1,
		});
		for (let i = 0; i < NODE_COUNT; i++) {
			let response;
			retries = 0;
			do {
				await delay(200);
				response = await sendOperation(ctx.nodes[i], {
					operation: 'search_by_id',
					table: 'test',
					get_attributes: ['id', 'name'],
					ids: ['post-teardown-1'],
				});
			} while (response.length === 0 && retries++ < 20);
			equal(
				response.length,
				1,
				`v5 mesh broken after bridge teardown: node ${i} ${ctx.nodes[i].hostname} did not receive post-teardown write`
			);
		}
		await killHarper({ harper: legacy });
		await assertLegacyAuditHasNoEcho(legacy, ['old-data-1']);
	});
});
