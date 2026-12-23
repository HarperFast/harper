import { get as envGet } from '../utility/environment/environmentManager.ts';
import { CONFIG_PARAMS } from '../utility/hdbTerms.ts';
import { ClientError } from '../utility/errors/hdbError.ts';

/**
 * Check if Harper is running in read-only mode.
 * Read-only mode can be enabled via:
 * - HARPER_READONLY environment variable (anything but empty, 0 or false in any case)
 * - --readonly CLI flag
 * - storage.readOnly config setting
 */
let _isReadOnlyMode: boolean | undefined;
export function __setReadOnlyModeForTest(value: boolean | undefined): void {
	_isReadOnlyMode = value;
}

export function hasReadOnlyFlag(): boolean {
	return process.argv.includes('--readonly') || process.argv.includes('--read-only');
}

export function isReadOnlyMode(): boolean {
	if (_isReadOnlyMode !== undefined) return _isReadOnlyMode;
	const envReadOnly = process.env.HARPER_READONLY?.trim().toLowerCase();
	if (envReadOnly && envReadOnly !== '0' && envReadOnly !== 'false') {
		_isReadOnlyMode = true;
		return true;
	}
	if (hasReadOnlyFlag()) {
		_isReadOnlyMode = true;
		return true;
	}
	if (envGet(CONFIG_PARAMS.STORAGE_READONLY)) {
		_isReadOnlyMode = true;
		return true;
	}
	_isReadOnlyMode = false;
	return false;
}

export function readOnlyModeError(): ClientError {
	return new ClientError('Server is in read-only mode', 405);
}
