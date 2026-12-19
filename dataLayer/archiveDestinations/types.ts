import type { AcquisitionScope } from '../archiveSources/scope.ts';

/** The complete usable destination, its key or SAS included. Never persisted or logged. */
export interface TransientDestination {
	destination: Record<string, unknown>;
}

/**
 * One archive being written to a store in numbered parts, sent one at a time. Nothing at the destination
 * reads as an archive until `complete` resolves.
 */
export interface ArchiveUpload {
	/** Idempotent for a part number: a failed part is sent again with the same bytes. */
	putPart(partNumber: number, body: Buffer): Promise<void>;
	/** A check the store needs before `complete`. Its failure means nothing was published. */
	prepareComplete?(): Promise<void>;
	complete(): Promise<void>;
	/** Discards what was sent, under `scope`: the upload's own may be what failed. A store with nothing to discard resolves. */
	abort(scope: AcquisitionScope): Promise<void>;
}

/** One kind of place a `get_backup` archive can be sent to. */
export interface ArchiveDestinationAdapter<Spec> {
	readonly type: string;
	/** Refuses a malformed `destination` with a ClientError that quotes none of its values. */
	parse(raw: Record<string, unknown>): { spec: Spec; transient: TransientDestination };
	/** Holds no key or SAS: it is persisted in the job row and logged. */
	persisted(spec: Spec): Record<string, unknown>;
	/** Under the same constraint as `persisted`; it names the destination in results and errors. */
	describe(spec: Spec): string;
	/** Every request it and the upload it returns make goes out under `scope`. */
	begin(spec: Spec, scope: AcquisitionScope): Promise<ArchiveUpload>;
	/** The CLI arguments `fromCli` folds into the destination; any other destination argument is refused. */
	readonly cliArguments: readonly string[];
	/** The `destination` object for a CLI `destination=<uri>`, its credentials from `env`; undefined when the URI is not this type's. */
	fromCli(
		uri: string,
		args: Record<string, unknown>,
		env: Record<string, string | undefined>
	): Record<string, unknown> | undefined;
}
