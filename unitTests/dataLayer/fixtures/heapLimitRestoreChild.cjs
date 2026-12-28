'use strict';

const { writeFileSync } = require('node:fs');
const { getHeapStatistics } = require('node:v8');

if (process.env.HARPER_RESTORE_CHILD_SPEC && process.env.HARPER_HEAP_LIMIT_FILE) {
	writeFileSync(process.env.HARPER_HEAP_LIMIT_FILE, String(getHeapStatistics().heap_size_limit));
}
