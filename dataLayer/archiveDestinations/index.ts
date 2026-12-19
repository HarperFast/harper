/**
 * The places `export_backup_archive` can send a `get_backup` archive to. Static, as the sources a restore
 * pulls from are. See dataLayer/DESIGN.md.
 */
import { ClientError } from '../../utility/errors/hdbError.ts';
import { requireObject } from '../archiveSources/spec.ts';
import { azureDestination } from './azure.ts';
import { s3Destination } from './s3.ts';
import type { ArchiveDestinationAdapter } from './types.ts';

const ADAPTERS = new Map<string, ArchiveDestinationAdapter<any>>(
	[azureDestination, s3Destination].map((adapter) => [adapter.type, adapter])
);

export function destinationAdapterFor(destination: unknown, field = 'destination'): ArchiveDestinationAdapter<any> {
	const object = requireObject(destination, field);
	const adapter = typeof object.type === 'string' ? ADAPTERS.get(object.type) : undefined;
	if (!adapter) {
		throw new ClientError(
			`'${field}.type' must be one of ${[...ADAPTERS.keys()].map((type) => `'${type}'`).join(', ')}`
		);
	}
	return adapter;
}

export function destinationFromCli(
	uri: string,
	args: Record<string, unknown>,
	env: Record<string, string | undefined>
): Record<string, unknown> | undefined {
	for (const adapter of ADAPTERS.values()) {
		const destination = adapter.fromCli(uri, args, env);
		if (destination) return destination;
	}
	return undefined;
}
