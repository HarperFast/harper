// Preload: refuses the staged HARPER_SET_CONFIG state the way a full volume does.
const fs = require('node:fs');
const { openSync, writeFileSync } = fs;

function refuse(path) {
	if (typeof path === 'string' && path.includes('.harper-config-state.pending.'))
		throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
}

fs.openSync = (...args) => {
	if (args[1] !== 'r') refuse(args[0]);
	return openSync(...args);
};
fs.writeFileSync = (...args) => {
	refuse(args[0]);
	return writeFileSync(...args);
};
