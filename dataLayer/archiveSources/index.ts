/**
 * The places `restore_backup_archive` can pull a `get_backup` archive from. Static: a component never
 * gets into the path of a super-user restore. See dataLayer/DESIGN.md.
 */
import { ClientError } from '../../utility/errors/hdbError.ts';
import { requireObject } from './spec.ts';
import { urlSource } from './url.ts';
import { s3Source } from './s3.ts';
import { azureSource } from './azure.ts';
import type { ArchiveSourceAdapter } from './types.ts';

// in the order `fromCli` is asked: an Azure blob URL is a url source unless the environment holds its key
const ADAPTERS = new Map<string, ArchiveSourceAdapter<any>>(
	[azureSource, s3Source, urlSource].map((adapter) => [adapter.type, adapter])
);

export function archiveSourceTypes(): string[] {
	return [...ADAPTERS.keys()];
}

/** The adapter a `source` (or a persisted `archive_source`) names by its `type`. */
export function adapterFor(source: unknown, field = 'source'): ArchiveSourceAdapter<any> {
	const object = requireObject(source, field);
	const adapter = typeof object.type === 'string' ? ADAPTERS.get(object.type) : undefined;
	if (!adapter) {
		throw new ClientError(
			`'${field}.type' must be one of ${archiveSourceTypes()
				.map((type) => `'${type}'`)
				.join(', ')}`
		);
	}
	return adapter;
}

/** The `source` object a CLI `source=<uri>` stands for, or undefined when no adapter takes the URI. */
export function sourceFromCli(
	uri: string,
	args: Record<string, unknown>,
	env: Record<string, string | undefined>
): Record<string, unknown> | undefined {
	for (const adapter of ADAPTERS.values()) {
		const source = adapter.fromCli?.(uri, args, env);
		if (source) return source;
	}
	return undefined;
}
