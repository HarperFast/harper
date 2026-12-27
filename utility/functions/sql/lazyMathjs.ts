/**
 * The mathjs functions behind the legacy SQL aggregates MAD, MEAN, MODE, PROD and MEDIAN.
 *
 * mathjs is loaded on the first call instead of with the SQL path: once loaded it holds about 22MB of heap,
 * and a statement that uses none of these aggregates never needs it.
 */
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { RUNTIME_SRC_ROOT } from '../../packageUtils.js';

// resolves as an import from core's own modules does, in the source tree and in a built one
const requireFromCore = createRequire(join(RUNTIME_SRC_ROOT, 'index.js'));
let mathjs: any;

function lazy(name: string) {
	return (values: any[]) => (mathjs ??= requireFromCore('mathjs'))[name](values);
}

export const mad = lazy('mad');
export const mean = lazy('mean');
export const mode = lazy('mode');
export const prod = lazy('prod');
export const median = lazy('median');
