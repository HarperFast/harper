import assert from 'node:assert';
import { inspect } from 'node:util';
import { decode, encode } from 'msgpackr';
import {
	ABSENT_PEER_CAPABILITIES,
	LOCAL_PROTOCOL_VERSION,
	MINIMUM_PROTOCOL_VERSION,
	ORIGIN_CURSORS_CAPABILITY,
	ORIGIN_FLOORS_CAPABILITY,
	RECORD_LOCKS_CAPABILITY,
	RESIDENCY_STUB_COPY_CAPABILITY,
	RESIDENCY_NOT_RESIDENT_CAPABILITY,
	RESIDENCY_SLOTS_CAPABILITY,
	SHARDING_RECOVERY_CAPABILITY,
	CONFIRMATION_MARKERS_CAPABILITY,
	peerSupportsConfirmationMarkers,
	OWN_ORIGIN_RECOVERY_CAPABILITY,
	LOG_ANSWER_CAPABILITY,
	peerSupportsLogAnswer,
	SUBSCRIPTION_SETUP_ACK_CAPABILITY,
	TABLE_LIFECYCLE_CAPABILITY,
	TOMBSTONE_COPY_CAPABILITY,
	buildLocalCapabilities,
	createUnknownCommandState,
	noteUnknownCommand,
	peerSupportsOriginCursors,
	peerCertifiesCheckpointFloors,
	peerSupportsOriginFloors,
	peerSupportsRecordLocks,
	peerSupportsResidencyStubCopy,
	peerSupportsResidencySlots,
	peerSupportsShardingRecovery,
	peerSupportsTombstoneCopy,
	receiverDeclaresTombstoneCopy,
	resolvePeerCapabilities,
	samePeerCapabilities,
	subscriptionSetupCapabilityFrom,
} from '#src/pro/replication/protocolCapabilities';
import { resolveSubscriptionSetupCapability } from '#src/pro/replication/replicationConnection';

const NODE_NAME = 140;

describe('resolvePeerCapabilities — absent and legacy shapes', () => {
	it('resolves an absent bag to the pre-registry defaults', () => {
		assert.deepStrictEqual(
			{ ...resolvePeerCapabilities(undefined) },
			{
				safeCopyAudit: 0,
				protocolVersion: MINIMUM_PROTOCOL_VERSION,
				subscriptionSetupAck: 0,
				subscriptionSetupBudgetMs: undefined,
				recordLocks: 0,
				originCursors: 0,
				originFloors: 0,
				tableLifecycle: 0,
				residencyStubCopy: 0,
				tombstoneCopy: 0,
				residencyNotResident: 0,
				residencySlots: 0,
				shardingRecovery: 0,
				confirmationMarkers: 0,
				ownOriginRecovery: 0,
				logAnswer: 0,
			}
		);
	});

	it('treats a four-element legacy NODE_NAME frame (no capability element) as absent', () => {
		const legacyFrame = [NODE_NAME, 'peer', 'data', []];
		assert.deepStrictEqual({ ...resolvePeerCapabilities(legacyFrame[4]) }, { ...ABSENT_PEER_CAPABILITIES });
	});

	it('reads a #646-shape bag that predates protocolVersion', () => {
		const resolved = resolvePeerCapabilities({ subscriptionSetupAck: 1, subscriptionSetupBudgetMs: 300 });
		assert.strictEqual(resolved.protocolVersion, MINIMUM_PROTOCOL_VERSION);
		assert.strictEqual(resolved.subscriptionSetupAck, 1);
		assert.strictEqual(resolved.subscriptionSetupBudgetMs, 300);
	});

	it('drops keys this build does not know instead of carrying them', () => {
		const resolved = resolvePeerCapabilities({ subscriptionSetupAck: 1, futureThing: 3, somethingElse: 'x' });
		assert.deepStrictEqual(Object.keys(resolved).sort(), [
			'confirmationMarkers',
			'logAnswer',
			'originCursors',
			'originFloors',
			'ownOriginRecovery',
			'protocolVersion',
			'recordLocks',
			'residencyNotResident',
			'residencySlots',
			'residencyStubCopy',
			'safeCopyAudit',
			'shardingRecovery',
			'subscriptionSetupAck',
			'subscriptionSetupBudgetMs',
			'tableLifecycle',
			'tombstoneCopy',
		]);
	});

	it('returns a frozen object', () => {
		const resolved = resolvePeerCapabilities({ subscriptionSetupAck: 1 });
		assert.strictEqual(Object.isFrozen(resolved), true);
		assert.throws(() => {
			'use strict';
			resolved.subscriptionSetupAck = 9;
		}, TypeError);
	});
});

describe('resolvePeerCapabilities — protocolVersion', () => {
	it('takes the lower of the local and peer versions', () => {
		assert.strictEqual(resolvePeerCapabilities({ protocolVersion: 5 }).protocolVersion, LOCAL_PROTOCOL_VERSION);
		assert.strictEqual(
			resolvePeerCapabilities({ protocolVersion: LOCAL_PROTOCOL_VERSION }).protocolVersion,
			LOCAL_PROTOCOL_VERSION
		);
		assert.strictEqual(resolvePeerCapabilities({ protocolVersion: 1 }).protocolVersion, 1);
	});

	it('floors an absent, unusable, or below-minimum version at the minimum', () => {
		for (const advertised of [undefined, null, 0, -3, 'v2', {}, NaN]) {
			assert.strictEqual(
				resolvePeerCapabilities({ protocolVersion: advertised }).protocolVersion,
				MINIMUM_PROTOCOL_VERSION,
				`advertised ${String(advertised)}`
			);
		}
	});

	it('treats a value whose numeric conversion throws as absent', () => {
		assert.strictEqual(
			resolvePeerCapabilities({ protocolVersion: { toString: 0 } }).protocolVersion,
			MINIMUM_PROTOCOL_VERSION
		);
	});

	it('is the descriptive absent-default and gates nothing on its own', () => {
		assert.strictEqual(ABSENT_PEER_CAPABILITIES.protocolVersion, MINIMUM_PROTOCOL_VERSION);
	});
});

describe('resolvePeerCapabilities — subscriptionSetupAck preserves the pre-registry comparison', () => {
	// The behavior being preserved is `capabilities?.subscriptionSetupAck >= SUBSCRIPTION_SETUP_ACK_CAPABILITY`,
	// which coerces its operand. Each row asserts the registry agrees with that comparison on the raw value.
	const advertised = [
		1,
		2,
		1.5,
		0,
		0.5,
		-1,
		true,
		false,
		'1',
		'2',
		'0',
		null,
		undefined,
		{},
		[],
		['2'],
		Infinity,
		-Infinity,
		NaN,
	];

	for (const value of advertised) {
		it(`agrees with the raw >= comparison for ${inspect(value)}`, () => {
			const legacySupported = value >= SUBSCRIPTION_SETUP_ACK_CAPABILITY;
			const resolved = resolvePeerCapabilities({ subscriptionSetupAck: value });
			assert.strictEqual(
				resolved.subscriptionSetupAck >= SUBSCRIPTION_SETUP_ACK_CAPABILITY,
				legacySupported,
				`raw ${String(value)} -> resolved ${resolved.subscriptionSetupAck}`
			);
		});
	}

	it('never reports a level above the one this build implements', () => {
		assert.strictEqual(
			resolvePeerCapabilities({ subscriptionSetupAck: 99 }).subscriptionSetupAck,
			SUBSCRIPTION_SETUP_ACK_CAPABILITY
		);
	});
});

describe('resolvePeerCapabilities — subscriptionSetupBudgetMs is a parameter, not a level', () => {
	it('accepts only a raw finite positive number, exactly as the pre-registry check did', () => {
		for (const value of [null, undefined, NaN, '300', -1, 0, Infinity, -Infinity, true, {}, []]) {
			assert.strictEqual(
				resolvePeerCapabilities({ subscriptionSetupBudgetMs: value }).subscriptionSetupBudgetMs,
				undefined,
				`advertised ${String(value)}`
			);
		}
		assert.strictEqual(resolvePeerCapabilities({ subscriptionSetupBudgetMs: 300 }).subscriptionSetupBudgetMs, 300);
	});

	it('is not min-clamped against the local advertised budget', () => {
		const local = buildLocalCapabilities(1000, true, true);
		const resolved = resolvePeerCapabilities({ subscriptionSetupBudgetMs: 900_000 });
		assert.ok(resolved.subscriptionSetupBudgetMs > local.subscriptionSetupBudgetMs);
		assert.strictEqual(resolved.subscriptionSetupBudgetMs, 900_000);
	});
});

describe('subscriptionSetupCapabilityFrom', () => {
	it('always yields a finite positive timeout the watchdog can schedule', () => {
		for (const bag of [
			undefined,
			{},
			{ subscriptionSetupAck: 1 },
			{ subscriptionSetupAck: 1, subscriptionSetupBudgetMs: NaN },
		]) {
			const { timeoutMs } = subscriptionSetupCapabilityFrom(resolvePeerCapabilities(bag), 150, true);
			assert.ok(Number.isFinite(timeoutMs) && timeoutMs > 0, `bag ${JSON.stringify(bag)} -> ${timeoutMs}`);
			assert.strictEqual(timeoutMs, 150);
		}
	});

	it('clamps a peer budget into [local, max(local*4, 10min)]', () => {
		const at = (budget, local) =>
			subscriptionSetupCapabilityFrom(
				resolvePeerCapabilities({ subscriptionSetupAck: 1, subscriptionSetupBudgetMs: budget }),
				local,
				true
			).timeoutMs;
		assert.strictEqual(at(300, 150), 300); // between the bounds
		assert.strictEqual(at(50, 150), 150); // below the local floor
		assert.strictEqual(at(86_400_000, 150_000), 600_000); // above the ceiling
		assert.strictEqual(at(86_400_000, 200_000), 800_000); // ceiling is local*4 once that exceeds 10min
	});

	it('ignores the peer budget when the local timeout is an explicit test override', () => {
		const resolved = resolvePeerCapabilities({ subscriptionSetupAck: 1, subscriptionSetupBudgetMs: 300 });
		assert.deepStrictEqual(subscriptionSetupCapabilityFrom(resolved, 25, false), { supported: true, timeoutMs: 25 });
	});

	it('agrees with the resolveSubscriptionSetupCapability view exported for the call site', () => {
		for (const bag of [
			undefined,
			{},
			{ subscriptionSetupAck: 1 },
			{ subscriptionSetupAck: 2, subscriptionSetupBudgetMs: 300 },
			{ subscriptionSetupAck: 1, subscriptionSetupBudgetMs: 86_400_000 },
		]) {
			assert.deepStrictEqual(
				resolveSubscriptionSetupCapability(bag, 150),
				subscriptionSetupCapabilityFrom(resolvePeerCapabilities(bag), 150, true),
				`bag ${JSON.stringify(bag)}`
			);
		}
	});
});

describe('buildLocalCapabilities / the advertised NODE_NAME frame', () => {
	it('advertises exactly the registry keys, frozen', () => {
		const local = buildLocalCapabilities(90_000, true, true, true);
		assert.deepStrictEqual(
			{ ...local },
			{
				safeCopyAudit: 1,
				protocolVersion: LOCAL_PROTOCOL_VERSION,
				subscriptionSetupAck: SUBSCRIPTION_SETUP_ACK_CAPABILITY,
				subscriptionSetupBudgetMs: 90_000,
				recordLocks: RECORD_LOCKS_CAPABILITY,
				originCursors: ORIGIN_CURSORS_CAPABILITY,
				originFloors: ORIGIN_FLOORS_CAPABILITY,
				tableLifecycle: TABLE_LIFECYCLE_CAPABILITY,
				residencyStubCopy: RESIDENCY_STUB_COPY_CAPABILITY,
				tombstoneCopy: TOMBSTONE_COPY_CAPABILITY,
				residencyNotResident: RESIDENCY_NOT_RESIDENT_CAPABILITY,
				residencySlots: RESIDENCY_SLOTS_CAPABILITY,
				shardingRecovery: SHARDING_RECOVERY_CAPABILITY,
				confirmationMarkers: CONFIRMATION_MARKERS_CAPABILITY,
				ownOriginRecovery: OWN_ORIGIN_RECOVERY_CAPABILITY,
				logAnswer: LOG_ANSWER_CAPABILITY,
			}
		);
		assert.strictEqual(Object.isFrozen(local), true);
	});

	it('advertises originCursors only with per-origin transaction logs', () => {
		assert.strictEqual(buildLocalCapabilities(90_000, true, false).originCursors, 0);
		assert.strictEqual(peerSupportsOriginCursors(resolvePeerCapabilities(buildLocalCapabilities(1, true, true))), true);
		assert.strictEqual(
			peerSupportsOriginCursors(resolvePeerCapabilities(buildLocalCapabilities(1, true, false))),
			false
		);
	});

	it('advertises logAnswer only with per-origin transaction logs, which a release that certifies floors lacks', () => {
		assert.strictEqual(buildLocalCapabilities(90_000, true, false).logAnswer, 0);
		assert.strictEqual(
			peerSupportsLogAnswer(resolvePeerCapabilities(buildLocalCapabilities(1, true, true, true))),
			true
		);
		const { logAnswer: _omitted, ...releasedBag } = buildLocalCapabilities(1, true, true, true);
		const released = resolvePeerCapabilities(releasedBag);
		assert.strictEqual(peerCertifiesCheckpointFloors(released), true);
		assert.strictEqual(peerSupportsLogAnswer(released), false);
	});

	it('round-trips through this node into the pre-registry setup behavior', () => {
		// What a current peer advertises must still enable acknowledgement and carry its budget.
		const resolved = resolvePeerCapabilities(buildLocalCapabilities(90_000, true, true));
		assert.strictEqual(resolved.subscriptionSetupAck, SUBSCRIPTION_SETUP_ACK_CAPABILITY);
		assert.strictEqual(resolved.subscriptionSetupBudgetMs, 90_000);
		assert.strictEqual(resolved.protocolVersion, LOCAL_PROTOCOL_VERSION);
	});

	it('keeps the NODE_NAME frame a five-element array whose element 4 is the bag', () => {
		// Guards the outer wire shape only. Backward compatibility is proved by the legacy-shape resolver
		// cases above — a golden of the NEW bytes cannot show that an old reader tolerates them.
		const frame = encode([NODE_NAME, 'this-node', 'data', [], buildLocalCapabilities(90_000, true, true, true)]);
		assert.strictEqual(frame[0] > 127, true, 'first byte must mark this a command frame');
		const decoded = decode(frame);
		assert.strictEqual(decoded.length, 5);
		assert.strictEqual(decoded[0], NODE_NAME);
		assert.deepStrictEqual(
			{ ...decoded[4] },
			{
				safeCopyAudit: 1,
				protocolVersion: LOCAL_PROTOCOL_VERSION,
				subscriptionSetupAck: SUBSCRIPTION_SETUP_ACK_CAPABILITY,
				subscriptionSetupBudgetMs: 90_000,
				recordLocks: RECORD_LOCKS_CAPABILITY,
				originCursors: ORIGIN_CURSORS_CAPABILITY,
				originFloors: ORIGIN_FLOORS_CAPABILITY,
				tableLifecycle: TABLE_LIFECYCLE_CAPABILITY,
				residencyStubCopy: RESIDENCY_STUB_COPY_CAPABILITY,
				tombstoneCopy: TOMBSTONE_COPY_CAPABILITY,
				residencyNotResident: RESIDENCY_NOT_RESIDENT_CAPABILITY,
				residencySlots: RESIDENCY_SLOTS_CAPABILITY,
				shardingRecovery: SHARDING_RECOVERY_CAPABILITY,
				confirmationMarkers: CONFIRMATION_MARKERS_CAPABILITY,
				ownOriginRecovery: OWN_ORIGIN_RECOVERY_CAPABILITY,
				logAnswer: LOG_ANSWER_CAPABILITY,
			}
		);
	});
});

describe('resolvePeerCapabilities — recordLocks is a level that fails closed when absent', () => {
	it('is absent from a bag-less peer and from a #813-shape bag that predates it', () => {
		assert.strictEqual(ABSENT_PEER_CAPABILITIES.recordLocks, 0);
		assert.strictEqual(peerSupportsRecordLocks(ABSENT_PEER_CAPABILITIES), false);
		const registryOnly = resolvePeerCapabilities({
			protocolVersion: LOCAL_PROTOCOL_VERSION,
			subscriptionSetupAck: 1,
			subscriptionSetupBudgetMs: 90_000,
		});
		assert.strictEqual(registryOnly.recordLocks, 0);
		assert.strictEqual(peerSupportsRecordLocks(registryOnly), false);
	});

	it('is supported exactly when the peer advertises the level this build implements, and no other', () => {
		assert.strictEqual(
			peerSupportsRecordLocks(resolvePeerCapabilities({ recordLocks: RECORD_LOCKS_CAPABILITY })),
			true
		);
		assert.strictEqual(peerSupportsRecordLocks(resolvePeerCapabilities(buildLocalCapabilities(1, true, true))), true);
		// Level 1 was Ricart–Agrawala. A peer still advertising it is a different arbiter, not a slower
		// one, so it is not a lock participant at all — versions are mutually exclusive, not ordered.
		assert.strictEqual(peerSupportsRecordLocks(resolvePeerCapabilities({ recordLocks: 1 })), false);
		for (const advertised of [0, -1, 0.5, false, '0', null, undefined, {}, 'yes', NaN]) {
			assert.strictEqual(
				peerSupportsRecordLocks(resolvePeerCapabilities({ recordLocks: advertised })),
				false,
				`advertised ${String(advertised)}`
			);
		}
	});

	it('keeps a level above the one this build implements, and treats it as a different arbiter', () => {
		// Not clamped: folding 7 down to 2 would admit a future-level peer to the ring as supported.
		assert.strictEqual(resolvePeerCapabilities({ recordLocks: 7 }).recordLocks, 7);
		assert.strictEqual(peerSupportsRecordLocks(resolvePeerCapabilities({ recordLocks: 7 })), false);
	});

	it('is advertised only by a node that has enabled cluster record locks', () => {
		assert.strictEqual(buildLocalCapabilities(90_000, false, true).recordLocks, 0);
		assert.strictEqual(
			peerSupportsRecordLocks(resolvePeerCapabilities(buildLocalCapabilities(90_000, false, true))),
			false
		);
	});

	it('does not move the protocol version: an additive key is not a shape change', () => {
		assert.strictEqual(LOCAL_PROTOCOL_VERSION, 2);
	});
});

describe('samePeerCapabilities', () => {
	it('compares field values, not object identity', () => {
		const a = resolvePeerCapabilities({ subscriptionSetupAck: 1, subscriptionSetupBudgetMs: 300 });
		const b = resolvePeerCapabilities({ subscriptionSetupAck: 1, subscriptionSetupBudgetMs: 300 });
		assert.notStrictEqual(a, b, 'each resolution is a fresh object');
		assert.strictEqual(samePeerCapabilities(a, b), true);
	});

	it('reports a change when the peer upgrades or downgrades', () => {
		const legacy = resolvePeerCapabilities(undefined);
		const current = resolvePeerCapabilities(buildLocalCapabilities(90_000, true, true));
		assert.strictEqual(samePeerCapabilities(legacy, current), false);
		assert.strictEqual(samePeerCapabilities(current, legacy), false);
		// A #813-era peer differs from a current one in recordLocks alone.
		const registryOnly = resolvePeerCapabilities({
			protocolVersion: LOCAL_PROTOCOL_VERSION,
			subscriptionSetupAck: SUBSCRIPTION_SETUP_ACK_CAPABILITY,
			subscriptionSetupBudgetMs: 90_000,
		});
		assert.strictEqual(samePeerCapabilities(registryOnly, current), false);
	});

	it('treats "never posted" as a change', () => {
		assert.strictEqual(samePeerCapabilities(undefined, ABSENT_PEER_CAPABILITIES), false);
	});

	it('reports a change in originCursors alone', () => {
		const withCursors = resolvePeerCapabilities(buildLocalCapabilities(90_000, true, true));
		const withoutCursors = resolvePeerCapabilities(buildLocalCapabilities(90_000, true, false));
		assert.strictEqual(samePeerCapabilities(withCursors, withoutCursors), false);
	});

	it('reports a change in originFloors alone', () => {
		const full = resolvePeerCapabilities(buildLocalCapabilities(90_000, true, true));
		const withoutFloors = resolvePeerCapabilities({ ...buildLocalCapabilities(90_000, true, true), originFloors: 0 });
		assert.strictEqual(peerSupportsOriginCursors(withoutFloors), true);
		assert.strictEqual(samePeerCapabilities(full, withoutFloors), false);
	});
});

describe('originFloors level 2 (harper-pro#922 items 3–4)', () => {
	it('advertises level 2 only with durable floors, and resolves to the lower side', () => {
		assert.strictEqual(buildLocalCapabilities(90_000, true, true, true).originFloors, 2);
		assert.strictEqual(buildLocalCapabilities(90_000, true, true).originFloors, 1);
		assert.strictEqual(buildLocalCapabilities(90_000, true, true, false).originFloors, 1);
		assert.strictEqual(buildLocalCapabilities(90_000, true, false).originFloors, 0);
		assert.strictEqual(peerCertifiesCheckpointFloors(resolvePeerCapabilities({ originFloors: 2 })), true);
		assert.strictEqual(peerCertifiesCheckpointFloors(resolvePeerCapabilities({ originFloors: 2 }, 1)), false);
		assert.strictEqual(peerSupportsOriginFloors(resolvePeerCapabilities({ originFloors: 2 }, 1)), true);
		assert.strictEqual(peerCertifiesCheckpointFloors(resolvePeerCapabilities({ originFloors: 1 })), false);
		assert.strictEqual(resolvePeerCapabilities({ originFloors: 7 }, 1).originFloors, 1);
	});
});

describe('resolvePeerCapabilities — originFloors is a level, absent means no certificates either way', () => {
	it('resolves absent, malformed and pre-#922 bags to 0', () => {
		for (const bag of [undefined, {}, { originFloors: 'yes' }, { originFloors: NaN }, { originCursors: 1 }]) {
			assert.strictEqual(peerSupportsOriginFloors(resolvePeerCapabilities(bag)), false, inspect(bag));
		}
	});

	it('clamps a newer level to the one this build implements', () => {
		assert.strictEqual(resolvePeerCapabilities({ originFloors: 7 }).originFloors, ORIGIN_FLOORS_CAPABILITY);
		assert.strictEqual(peerSupportsOriginFloors(resolvePeerCapabilities({ originFloors: '1' })), true);
	});

	it('is advertised only with per-origin transaction logs, like originCursors', () => {
		assert.strictEqual(buildLocalCapabilities(90_000, true, false).originFloors, 0);
		assert.strictEqual(peerSupportsOriginFloors(resolvePeerCapabilities(buildLocalCapabilities(1, true, true))), true);
		assert.strictEqual(
			peerSupportsOriginFloors(resolvePeerCapabilities(buildLocalCapabilities(1, true, false))),
			false
		);
	});
});

describe("resolvePeerCapabilities — originCursors is a level, absent means today's resume", () => {
	it('resolves absent, malformed and pre-#989 bags to 0', () => {
		for (const bag of [undefined, {}, { originCursors: 'yes' }, { originCursors: NaN }, { recordLocks: 4 }]) {
			assert.strictEqual(peerSupportsOriginCursors(resolvePeerCapabilities(bag)), false, inspect(bag));
		}
	});

	it('clamps a newer level to the one this build implements', () => {
		assert.strictEqual(resolvePeerCapabilities({ originCursors: 7 }).originCursors, ORIGIN_CURSORS_CAPABILITY);
		assert.strictEqual(peerSupportsOriginCursors(resolvePeerCapabilities({ originCursors: '1' })), true);
	});
});

describe('noteUnknownCommand', () => {
	it('counts every occurrence on the connection', () => {
		const state = createUnknownCommandState();
		noteUnknownCommand(state, 200);
		assert.strictEqual(state.count, 1);
		noteUnknownCommand(state, 201);
		assert.strictEqual(state.count, 2);
		assert.strictEqual(state.lastCommand, 201);
	});

	it('counts a non-numeric command but never logs it', () => {
		// `decode()` yields whatever the peer put in element 0; `[{}, payload]` reaches this branch.
		const state = createUnknownCommandState();
		for (const command of [{}, 'OPERATION', null, 1.5, Number.MAX_VALUE * 2, [], true]) {
			assert.strictEqual(noteUnknownCommand(state, command), 'non-numeric', `command ${inspect(command)}`);
		}
		assert.strictEqual(state.count, 7);
		assert.strictEqual(state.lastCommand, undefined);
	});

	it('reports a safe integer code as itself', () => {
		assert.strictEqual(noteUnknownCommand(createUnknownCommandState(), 200), 200);
	});

	it('starts a fresh connection at zero, so a reconnect can publish its own count', () => {
		assert.strictEqual(createUnknownCommandState().count, 0);
	});
});

describe('safeCopyAudit', () => {
	it('requires the exact advertised safety level', () => {
		for (const value of [undefined, null, true, '1', 0, 2, NaN])
			assert.strictEqual(resolvePeerCapabilities({ safeCopyAudit: value }).safeCopyAudit, 0);
		assert.strictEqual(resolvePeerCapabilities({ safeCopyAudit: 1 }).safeCopyAudit, 1);
		assert.strictEqual(
			samePeerCapabilities(resolvePeerCapabilities({}), resolvePeerCapabilities({ safeCopyAudit: 1 })),
			false
		);
	});
});

describe('residencyStubCopy', () => {
	it('is unsupported for an absent, empty or pre-key bag', () => {
		for (const bag of [undefined, {}, { residencyStubCopy: 0 }, { residencyStubCopy: 'no' }, { tableLifecycle: 1 }])
			assert.strictEqual(peerSupportsResidencyStubCopy(resolvePeerCapabilities(bag)), false, JSON.stringify(bag));
	});

	it('is supported from the advertised level and clamped to the one this build implements', () => {
		assert.strictEqual(
			peerSupportsResidencyStubCopy(resolvePeerCapabilities(buildLocalCapabilities(1, false, false))),
			true
		);
		assert.strictEqual(
			resolvePeerCapabilities({ residencyStubCopy: 5 }).residencyStubCopy,
			RESIDENCY_STUB_COPY_CAPABILITY
		);
	});

	it('reports a change in residencyStubCopy alone', () => {
		const full = resolvePeerCapabilities(buildLocalCapabilities(90_000, true, true));
		const without = resolvePeerCapabilities({ ...buildLocalCapabilities(90_000, true, true), residencyStubCopy: 0 });
		assert.strictEqual(samePeerCapabilities(full, without), false);
	});
});

describe('tombstoneCopy', () => {
	it('is unsupported for an absent, empty or pre-key bag', () => {
		for (const bag of [undefined, {}, { tombstoneCopy: 0 }, { tombstoneCopy: 'no' }, { residencyStubCopy: 1 }])
			assert.strictEqual(peerSupportsTombstoneCopy(resolvePeerCapabilities(bag)), false, JSON.stringify(bag));
	});

	it('is advertised only with per-origin logs (RocksDB) and clamped to the level this build implements', () => {
		for (const perOriginLogs of [true, false])
			assert.strictEqual(
				peerSupportsTombstoneCopy(resolvePeerCapabilities(buildLocalCapabilities(1, false, perOriginLogs))),
				perOriginLogs
			);
		assert.strictEqual(resolvePeerCapabilities({ tombstoneCopy: 5 }).tombstoneCopy, TOMBSTONE_COPY_CAPABILITY);
	});

	it('reports a change in tombstoneCopy alone', () => {
		const full = resolvePeerCapabilities(buildLocalCapabilities(90_000, true, true));
		const without = resolvePeerCapabilities({ ...buildLocalCapabilities(90_000, true, true), tombstoneCopy: 0 });
		assert.strictEqual(samePeerCapabilities(full, without), false);
	});
});

describe('residencyNotResident', () => {
	it('defaults absent and invalid levels to unsupported', () => {
		for (const value of [undefined, null, 0, -1, 'no', {}, { toString: 0 }])
			assert.equal(resolvePeerCapabilities({ residencyNotResident: value }).residencyNotResident, 0);
	});

	it('advertises and clamps the additive level without changing the protocol version', () => {
		const local = buildLocalCapabilities(1, false, false);
		assert.equal(local.residencyNotResident, 1);
		assert.equal(local.protocolVersion, 2);
		for (const value of [1, 5, '1'])
			assert.equal(resolvePeerCapabilities({ residencyNotResident: value }).residencyNotResident, 1);
	});

	it('reports a change in residencyNotResident alone', () => {
		const full = resolvePeerCapabilities(buildLocalCapabilities(90_000, true, true));
		const without = resolvePeerCapabilities({ ...buildLocalCapabilities(90_000, true, true), residencyNotResident: 0 });
		assert.equal(samePeerCapabilities(full, without), false);
	});
});

describe('residencySlots capability', () => {
	it('uses node-list fallback until the peer advertises slot support', () => {
		for (const bag of [undefined, {}, { residencySlots: 0 }, { residencySlots: 'invalid' }])
			assert.equal(peerSupportsResidencySlots(resolvePeerCapabilities(bag)), false);
		assert.equal(peerSupportsResidencySlots(resolvePeerCapabilities({ residencySlots: 1 })), true);
		assert.equal(peerSupportsResidencySlots(resolvePeerCapabilities({ residencySlots: 99 })), true);
	});
	it('reports a slot capability change independently', () => {
		assert.equal(
			samePeerCapabilities(resolvePeerCapabilities({ residencySlots: 1 }), resolvePeerCapabilities({})),
			false
		);
	});
});

describe('Sharding recovery capability', () => {
	it('requires the minimum level and republishes a recovery-only change', () => {
		assert.equal(peerSupportsShardingRecovery(resolvePeerCapabilities({})), false);
		assert.equal(peerSupportsShardingRecovery(resolvePeerCapabilities({ shardingRecovery: 1 })), false);
		assert.equal(peerSupportsShardingRecovery(resolvePeerCapabilities({ shardingRecovery: 2 })), true);
		assert.equal(
			samePeerCapabilities(resolvePeerCapabilities({}), resolvePeerCapabilities({ shardingRecovery: 1 })),
			false
		);
		assert.equal(buildLocalCapabilities(1000, false, true).shardingRecovery, SHARDING_RECOVERY_CAPABILITY);
		assert.equal(buildLocalCapabilities(1000, false, false).shardingRecovery, 0);
	});
});

describe('Confirmation markers capability (harper-pro#1351)', () => {
	it('is advertised by every build, and an absent or zero level is unsupported', () => {
		assert.equal(buildLocalCapabilities(1000, false, false).confirmationMarkers, CONFIRMATION_MARKERS_CAPABILITY);
		assert.equal(peerSupportsConfirmationMarkers(resolvePeerCapabilities({})), false);
		assert.equal(peerSupportsConfirmationMarkers(resolvePeerCapabilities({ confirmationMarkers: 0 })), false);
		assert.equal(peerSupportsConfirmationMarkers(resolvePeerCapabilities({ confirmationMarkers: 1 })), true);
		assert.equal(
			samePeerCapabilities(resolvePeerCapabilities({}), resolvePeerCapabilities({ confirmationMarkers: 1 })),
			false
		);
	});
});

describe('receiverDeclaresTombstoneCopy', () => {
	it('reads a numeric level of at least the local one on any request entry', () => {
		assert.equal(
			receiverDeclaresTombstoneCopy([{ name: 'a' }, { name: 'b', tombstoneCopy: TOMBSTONE_COPY_CAPABILITY }]),
			true
		);
		assert.equal(receiverDeclaresTombstoneCopy([{ tombstoneCopy: TOMBSTONE_COPY_CAPABILITY + 1 }]), true);
	});

	it('declares nothing for an absent, non-numeric or malformed value', () => {
		for (const entries of [
			undefined,
			null,
			{},
			[],
			[null],
			[{ name: 'a' }],
			[{ tombstoneCopy: 0 }],
			[{ tombstoneCopy: '1' }],
			[{ tombstoneCopy: true }],
			[{ tombstoneCopy: NaN }],
			[{ tombstoneCopy: Infinity }],
		])
			assert.equal(receiverDeclaresTombstoneCopy(entries), false, inspect(entries));
	});
});
