import type { Readable } from 'node:stream';
import type { AcquisitionScope } from './scope.ts';

/** The complete usable source, a URL's path and query and any key or SAS included. Never persisted or logged. */
export interface TransientCredential {
	source: Record<string, unknown>;
}

export interface OpenedArchive {
	stream: Readable;
	contentLength?: number;
}

/**
 * One kind of place a `get_backup` archive can be pulled from. Registering one takes its file, a line in
 * `index.ts`, and a pass of the shared contract suite (`unitTests/dataLayer/archiveSources/`).
 */
export interface ArchiveSourceAdapter<Spec> {
	readonly type: string;
	/** Refuses a malformed `source` with a ClientError that quotes none of its values. */
	parse(raw: Record<string, unknown>): { spec: Spec; transient: TransientCredential };
	/** Holds no bearer, key, URL path or URL query: it is persisted in the job row and logged. */
	persisted(spec: Spec): Record<string, unknown>;
	/** Under the same constraint as `persisted`; it names the source in results, records and errors. */
	describe(spec: Spec): string;
	/** Registers every socket, request and stream it creates with `scope` before it awaits anything. */
	open(spec: Spec, scope: AcquisitionScope): Promise<OpenedArchive>;
	/** The `source` object for a CLI `source=<uri>`, its credentials from `env`; undefined when the URI is not this type's. */
	fromCli?(
		uri: string,
		args: Record<string, unknown>,
		env: Record<string, string | undefined>
	): Record<string, unknown> | undefined;
}
