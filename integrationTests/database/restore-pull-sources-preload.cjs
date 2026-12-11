'use strict';

// Loaded into every worker through `threads.preloadRequire`: routes the test host names to the test's HTTPS
// double and trusts its certificate (utility/httpsGet.ts's test transport).
const transport = process.env.HARPER_TEST_ARCHIVE_TRANSPORT;
if (transport) globalThis[Symbol.for('harper.httpsGet.testTransport')] = JSON.parse(transport);
