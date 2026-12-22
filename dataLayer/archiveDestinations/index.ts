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

/** Every argument `destination=<uri>` can fold into the destination object. */
export const DESTINATION_CLI_ARGUMENTS = [
	...new Set([...ADAPTERS.values()].flatMap((adapter) => adapter.cliArguments)),
];

export function destinationFromCli(
	uri: string,
	args: Record<string, unknown>,
	env: Record<string, string | undefined>
): Record<string, unknown> | undefined {
	for (const adapter of ADAPTERS.values()) {
		const destination = adapter.fromCli(uri, args, env);
		if (!destination) continue;
		// a `?` would become part of the object's name, which is recorded: a SAS pasted there must not be
		if (/[?#]/.test(uri)) {
			throw new ClientError(
				`destination= takes no query or fragment; credentials come from HARPER_DESTINATION_* environment variables`
			);
		}
		const unused = DESTINATION_CLI_ARGUMENTS.find(
			(name) => args[name] !== undefined && !adapter.cliArguments.includes(name)
		);
		if (unused) throw new ClientError(`${unused}= does not apply to an ${adapter.type} destination`);
		return destination;
	}
	return undefined;
}
