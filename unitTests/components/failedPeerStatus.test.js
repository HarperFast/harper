'use strict';

// A replicated deploy_component that a peer refuses fails with `failed_peers`, the failed entries of the
// deployment's `peer_results`. The replicator's failed entry carries `statusCode` only when the peer answered with
// an error status; the deploy keeps it there, so a caller can tell a peer that refused from one it never reached.

const assert = require('node:assert');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const testUtils = require('../testUtils.js');
testUtils.preTestPrep();

const env = require('#src/utility/environment/environmentManager');
const { CONFIG_PARAMS } = require('#src/utility/hdbTerms');
const { server } = require('#src/server/Server');
const { deployComponent } = require('#src/components/operations');
const { packageDirectory } = require('#src/components/packageComponent');
const { resetRestartNeeded } = require('#src/components/requestRestart');

describe("a replicated deploy keeps a refusing peer's status in failed_peers", function () {
	this.timeout(20_000);
	const PROJECT = 'failed-peer-status-app';
	let componentsRoot;
	let priorComponentsRoot;
	let sourceDir;
	let originalReplicateOperation;

	before(async function () {
		priorComponentsRoot = env.get(CONFIG_PARAMS.COMPONENTSROOT);
		componentsRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'failed-peer-status-root-'));
		env.setProperty(CONFIG_PARAMS.COMPONENTSROOT, componentsRoot);
		sourceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'failed-peer-status-src-'));
		await fs.writeFile(path.join(sourceDir, 'resources.js'), 'export {};\n');
		originalReplicateOperation = server.replication.replicateOperation;
		// The two shapes replicateOperation's per-peer catch produces: a peer that answered with an error status,
		// and one that was never reached.
		const replicated = [
			{ status: 'failed', reason: 'Error: ClientError: refused by the peer', node: 'refuser', statusCode: 400 },
			{ status: 'failed', reason: 'Error: connect ECONNREFUSED 10.0.0.3:9933', node: 'unreached' },
		];
		server.replication.replicateOperation = async (operation, options) => {
			for (const result of replicated) options?.onPeerResult?.(result);
			return { message: '', replicated };
		};
	});

	after(async function () {
		server.replication.replicateOperation = originalReplicateOperation;
		env.setProperty(CONFIG_PARAMS.COMPONENTSROOT, priorComponentsRoot);
		// A first deploy of a component asks for a restart, which this process never performs.
		resetRestartNeeded();
		await fs.rm(componentsRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		await fs.rm(sourceDir, { recursive: true, force: true });
	});

	it('reports statusCode for the peer that refused, and none for the peer it never reached', async function () {
		const archive = await packageDirectory(sourceDir, { skip_node_modules: true });
		let failure;
		try {
			await deployComponent({
				operation: 'deploy_component',
				project: PROJECT,
				payload: archive.toString('base64'),
				restart: false,
				replicated: true,
			});
		} catch (error) {
			failure = error;
		}
		assert.ok(failure, 'a deploy that two peers did not take must fail');
		const failedPeers = failure.http_resp_msg?.failed_peers;
		assert.deepStrictEqual(
			failedPeers?.map((peer) => [peer.node, peer.status, peer.statusCode]),
			[
				['refuser', 'failed', 400],
				['unreached', 'failed', undefined],
			]
		);
		assert.ok(!('statusCode' in failedPeers[1]));
	});
});
