// Calls `models.generate` from the main thread, which HTTP requests never reach: an HTTP listener on the main thread,
// on a port the test reads from MODEL_KEY_TEST_MAIN_PROBE_PORT_FILE.
import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const dist = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'dist');

export async function startOnMainThread() {
	const { models } = await import(pathToFileURL(join(dist, 'resources', 'models', 'Models.js')).href);
	const server = createServer(async (request, response) => {
		let result;
		try {
			await models.generate('from-main');
			result = { generated: true };
		} catch (error) {
			result = { generated: false, error: error.message };
		}
		response.setHeader('Content-Type', 'application/json');
		response.end(JSON.stringify(result));
	});
	server.listen(0, '127.0.0.1', () => {
		writeFileSync(process.env.MODEL_KEY_TEST_MAIN_PROBE_PORT_FILE, String(server.address().port));
	});
	server.unref();
}
