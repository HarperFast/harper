'use strict';

require('../testUtils');
const assert = require('node:assert');
const { mkdtempSync, writeFileSync, existsSync, unlinkSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { waitFor } = require('../waitFor.js');
const { rimrafSteadily } = require('#src/resources/blob');

describe('Removing a blob storage directory', function () {
	it('does not report a file that something else removed first', async function () {
		const directory = mkdtempSync(join(tmpdir(), 'harper-blob-storage-removal-'));
		const files = Array.from({ length: 200 }, (_, index) => join(directory, String(index)));
		for (const file of files) writeFileSync(file, 'blob');
		const removing = rimrafSteadily(directory);
		// the directory is listed by the time any file is gone; the rest are then removed underneath it
		await waitFor(() => files.some((file) => !existsSync(file)));
		for (const file of files) {
			try {
				unlinkSync(file);
			} catch {
				// already removed
			}
		}
		assert.deepStrictEqual(await removing, []);
		assert.ok(!existsSync(directory));
	});
});
