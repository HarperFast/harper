'use strict';

// Initializes a fresh process as a restore child does, then reports the root and blob paths it resolved.
const { initializeRestoreChildEnvironment } = require('#src/dataLayer/restoreChildCommands');
const { getHdbBasePath } = require('#src/utility/environment/environmentManager');
const { getBlobPathsForDatabaseName } = require('#src/resources/blob');

initializeRestoreChildEnvironment(JSON.parse(process.env.HARPER_RESTORE_CHILD_SPEC));
process.stdout.write(
	JSON.stringify({ hdbBasePath: getHdbBasePath(), blobPaths: getBlobPathsForDatabaseName('restorechildtarget') })
);
