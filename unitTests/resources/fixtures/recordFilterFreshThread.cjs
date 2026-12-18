'use strict';

// A thread that opens a database before it has opened any primary store, as a restarted worker does.
require('../../testUtils');
const { workerData } = require('node:worker_threads');
const { primaryStoreRecordFilter, resetRecordFiltersOnOpen } = require('#src/resources/recordFilter');

resetRecordFiltersOnOpen(workerData.path);
primaryStoreRecordFilter(workerData.path, workerData.store);
