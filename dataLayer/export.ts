import { loadRuntimeModule } from '../utility/packageUtils.js';

import * as search from './search.ts';
import * as AWSConnector from '../utility/AWS/AWSConnector.ts';
import * as awsSdkLoader from '../utility/AWS/awsSdkLoader.ts';
import * as stream from 'node:stream';
import * as hdbUtils from '../utility/common_utils.ts';
import fs from 'fs-extra';
import * as path from 'node:path';
import hdbLogger from '../utility/logging/harper_logger.ts';
import { promisify } from 'node:util';
import { pipeline } from 'node:stream/promises';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import * as hdbCommon from '../utility/common_utils.ts';
import { handleHDBError } from '../utility/errors/hdbError.ts';
import { HDB_ERROR_MSGS, HTTP_STATUS_CODES } from '../utility/errors/commonErrors.ts';

import { streamAsJSON } from '../server/serverHelpers/JSONStream.ts';
import { toCsvStream } from '../server/serverHelpers/contentTypes.ts';

const VALID_SEARCH_OPERATIONS = ['search_by_value', 'search_by_hash', 'sql', 'search_by_conditions'];
const VALID_EXPORT_FORMATS = ['json', 'csv'];
const JSON_TEXT = 'json';
const CSV = 'csv';
const LOCAL_JSON_EXPORT_MSG = 'Successfully exported JSON locally.';
const LOCAL_CSV_EXPORT_MSG = 'Successfully exported CSV locally.';
// Size is number of records
const S3_JSON_EXPORT_CHUNK_SIZE = 1000;

let Upload: any;

function loadUpload() {
	if (!Upload) ({ Upload } = awsSdkLoader.requireAwsSdk('@aws-sdk/lib-storage'));
	return Upload;
}

// Promisified function
const pSearchByHash = search.searchByHash;
const pSearchByValue = search.searchByValue;

/**
 * Allows for exporting and saving to a file system the receiving system has access to
 *
 * @param exportObject
 */
export async function export_local(exportObject: any) {
	hdbLogger.trace(
		`export_local request to path: ${exportObject.path}, filename: ${exportObject.filename}, format: ${exportObject.format}`
	);
	let errorMessage = exportCoreValidation(exportObject);
	if (!hdbUtils.isEmpty(errorMessage)) {
		hdbLogger.error(errorMessage);
		throw handleHDBError(new Error(), errorMessage, HTTP_STATUS_CODES.BAD_REQUEST, undefined, undefined, true);
	}

	if (hdbUtils.isEmpty(exportObject.path)) {
		hdbLogger.error(HDB_ERROR_MSGS.MISSING_VALUE('path'));
		throw handleHDBError(
			new Error(),
			HDB_ERROR_MSGS.MISSING_VALUE('path'),
			HTTP_STATUS_CODES.BAD_REQUEST,
			undefined,
			undefined,
			true
		);
	}

	//we will allow for a missing filename and autogen one based on the epoch
	let filename =
		(hdbUtils.isEmpty(exportObject.filename) ? new Date().getTime() : exportObject.filename) +
		'.' +
		exportObject.format;

	if (exportObject.path.endsWith(path.sep)) {
		exportObject.path = exportObject.path.substring(0, exportObject.path.length - 1);
	}

	let filePath = hdbUtils.buildFolderPath(exportObject.path, filename);
	await confirmPath(exportObject.path);
	let records = await getRecords(exportObject);
	return await saveToLocal(filePath, exportObject.format, records);
}

/**
 * stats the path sent in to verify the path exists, the user has access & the path is a directory
 * @param directoryPath
 */
async function confirmPath(directoryPath: string) {
	hdbLogger.trace('in confirmPath');
	if (hdbUtils.isEmptyOrZeroLength(directoryPath)) {
		throw handleHDBError(
			new Error(),
			`Invalid path: ${directoryPath}`,
			HTTP_STATUS_CODES.BAD_REQUEST,
			undefined,
			undefined,
			true
		);
	}
	let stats = undefined;
	try {
		stats = await fs.stat(directoryPath);
	} catch (err) {
		let errorMessage;
		if (err.code === 'ENOENT') {
			errorMessage = `path '${directoryPath}' does not exist`;
		} else if (err.code === 'EACCES') {
			errorMessage = `access to path '${directoryPath}' is denied`;
		} else {
			errorMessage = err.message;
		}
		hdbLogger.error(errorMessage);
		throw handleHDBError(new Error(), errorMessage, HTTP_STATUS_CODES.BAD_REQUEST, undefined, undefined, true);
	}
	if (!stats.isDirectory()) {
		let err = `path '${directoryPath}' is not a directory, please supply a valid folder path`;
		hdbLogger.error(err);
		throw handleHDBError(new Error(), err, HTTP_STATUS_CODES.BAD_REQUEST, undefined, undefined, true);
	}
	return true;
}

/**
 * takes the data and saves it to the file system
 * @param filePath
 * @param sourceDataFormat
 * @param data
 */
export async function saveToLocal(filePath: string, sourceDataFormat: string, data: any) {
	hdbLogger.trace('in saveToLocal');
	if (hdbCommon.isEmptyOrZeroLength(filePath)) {
		throw handleHDBError(
			new Error(),
			HDB_ERROR_MSGS.INVALID_VALUE('file_path'),
			HTTP_STATUS_CODES.BAD_REQUEST,
			undefined,
			undefined,
			true
		);
	}
	if (hdbCommon.isEmptyOrZeroLength(sourceDataFormat)) {
		throw handleHDBError(
			new Error(),
			HDB_ERROR_MSGS.INVALID_VALUE('Source format'),
			HTTP_STATUS_CODES.BAD_REQUEST,
			undefined,
			undefined,
			true
		);
	}
	if (hdbCommon.isEmpty(data)) {
		throw handleHDBError(
			new Error(),
			HDB_ERROR_MSGS.NOT_FOUND('Data'),
			HTTP_STATUS_CODES.BAD_REQUEST,
			undefined,
			undefined,
			true
		);
	}
	data = encodeBytes(data, sourceDataFormat === JSON_TEXT);

	if (sourceDataFormat === JSON_TEXT) {
		// so a failure never leaves a partial file at the path; an existing file keeps its mode, and a symlink
		// keeps pointing at the replaced file
		const target = await exportTarget(filePath);
		const existing = await fs.promises.stat(target).catch(() => undefined);
		const tempPath = `${target}.${randomUUID()}.tmp`;
		const writeStream = fs.createWriteStream(tempPath, { flags: 'wx', mode: existing ? existing.mode & 0o777 : 0o666 });
		try {
			await pipeline(streamAsJSON(data), writeStream);
			if (existing?.isFile()) await fs.promises.chmod(tempPath, existing.mode & 0o7777);
			await fs.promises.rename(tempPath, target);
		} catch (error) {
			if (!writeStream.closed) await once(writeStream, 'close');
			await fs.promises.unlink(tempPath).catch(() => {});
			throw error;
		}

		return {
			message: LOCAL_JSON_EXPORT_MSG,
			path: filePath,
		};
	} else if (sourceDataFormat === CSV) {
		// Create a write stream to the local export file.
		let writeStream = fs.createWriteStream(filePath);
		const columns = data.getColumns?.();
		await pipeline(toCsvStream(data, columns), writeStream);

		return {
			message: LOCAL_CSV_EXPORT_MSG,
			path: filePath,
		};
	}

	throw handleHDBError(new Error(), HDB_ERROR_MSGS.INVALID_VALUE('format'), HTTP_STATUS_CODES.BAD_REQUEST);
}

// the file a write to filePath lands on: through a chain of symlinks, even one whose last target does not exist yet,
// resolving each link against its real directory as the kernel does
async function exportTarget(filePath: string): Promise<string> {
	let target = filePath;
	// the kernel's own ELOOP limit
	for (let hops = 0; hops < 40; hops++) {
		const link = await fs.promises.lstat(target).catch(() => undefined);
		if (!link?.isSymbolicLink()) return target;
		target = path.resolve(await fs.promises.realpath(path.dirname(target)), await fs.promises.readlink(target));
	}
	throw Object.assign(new Error(`Too many levels of symbolic links: ${filePath}`), { code: 'ELOOP' });
}

/**
 *allows for exporting a result to s3
 * @param exportObject
 * @returns {*}
 */
export async function export_to_s3(exportObject: any) {
	if (!exportObject.s3 || Object.keys(exportObject.s3).length === 0) {
		throw handleHDBError(new Error(), HDB_ERROR_MSGS.MISSING_VALUE('S3 object'), HTTP_STATUS_CODES.BAD_REQUEST);
	}

	if (hdbUtils.isEmptyOrZeroLength(exportObject.s3.aws_access_key_id)) {
		throw handleHDBError(new Error(), HDB_ERROR_MSGS.MISSING_VALUE('aws_access_key_id'), HTTP_STATUS_CODES.BAD_REQUEST);
	}

	if (hdbUtils.isEmptyOrZeroLength(exportObject.s3.aws_secret_access_key)) {
		throw handleHDBError(
			new Error(),
			HDB_ERROR_MSGS.MISSING_VALUE('aws_secret_access_key'),
			HTTP_STATUS_CODES.BAD_REQUEST
		);
	}

	if (hdbUtils.isEmptyOrZeroLength(exportObject.s3.bucket)) {
		throw handleHDBError(new Error(), HDB_ERROR_MSGS.MISSING_VALUE('bucket'), HTTP_STATUS_CODES.BAD_REQUEST);
	}

	if (hdbUtils.isEmptyOrZeroLength(exportObject.s3.key)) {
		throw handleHDBError(new Error(), HDB_ERROR_MSGS.MISSING_VALUE('key'), HTTP_STATUS_CODES.BAD_REQUEST);
	}

	if (hdbUtils.isEmptyOrZeroLength(exportObject.s3.region)) {
		throw handleHDBError(new Error(), HDB_ERROR_MSGS.MISSING_VALUE('region'), HTTP_STATUS_CODES.BAD_REQUEST);
	}

	let errorMessage = exportCoreValidation(exportObject);
	if (!hdbUtils.isEmpty(errorMessage)) {
		throw handleHDBError(new Error(), errorMessage, HTTP_STATUS_CODES.BAD_REQUEST);
	}
	hdbLogger.trace(
		`called export_to_s3 to bucket: ${exportObject.s3.bucket} and query ${exportObject.search_operation.sql}`
	);

	loadUpload();
	let s3 = await AWSConnector.getS3AuthObj(
		exportObject.s3.aws_access_key_id,
		exportObject.s3.aws_secret_access_key,
		exportObject.s3.region
	);

	let data;
	try {
		data = await getRecords(exportObject);
	} catch (err) {
		hdbLogger.error(err);
		throw err;
	}

	let s3Name;
	let passThrough = new stream.PassThrough();

	if (exportObject.format === CSV) {
		s3Name = exportObject.s3.key + '.csv';
		stream.pipeline(toCsvStream(encodeBytes(data, false), data.getColumns?.()), passThrough, () => {});
	} else if (exportObject.format === JSON_TEXT) {
		s3Name = exportObject.s3.key + '.json';
		// Initialize an empty read stream.
		const readableStream = new stream.Readable();
		// Pipe the read stream to a pass through, this is what sends it to the S3 upload method.
		readableStream.pipe(passThrough);
		readableStream.on('error', (err) => {
			throw err;
		});
		// Use push to add data into the read stream queue.
		readableStream.push('[');
		let dataLength = data.length;
		let chunk = '';
		// Loop through the data and build chunks to push to the read stream.
		for (const [index, row] of data.entries()) {
			const record = encodeBytesInRecord(row, true);
			let stringChunk = index === dataLength - 1 ? JSON.stringify(record) : JSON.stringify(record) + ',';
			chunk += stringChunk;

			if (index !== 0 && index % S3_JSON_EXPORT_CHUNK_SIZE === 0) {
				// Use push to add data into the read stream queue.
				readableStream.push(chunk);
				// Once the chunk has been pushed we no longer need that data. Clear it out for the next lot.
				chunk = '';
			}
		}

		// If the loop is finished and there are still items in the chunk var push it to stream.
		if (chunk.length !== 0) {
			readableStream.push(chunk);
		}

		readableStream.push(']');
		// Done writing data
		readableStream.push(null);
	} else {
		throw handleHDBError(new Error(), HDB_ERROR_MSGS.INVALID_VALUE('format'), HTTP_STATUS_CODES.BAD_REQUEST);
	}

	// Multipart upload to S3
	// https://github.com/aws/aws-sdk-js-v3/tree/main/lib/lib-storage
	const UploadCtor = loadUpload();
	const parallelUpload = new UploadCtor({
		client: s3,
		params: { Bucket: exportObject.s3.bucket, Key: s3Name, Body: passThrough },
	});
	return parallelUpload.done();
}

// JSON and CSV have no binary type: a Bytes value is exported as {"$base64": "..."}, which Bytes writes decode
// serialized: scan the JSON a record serializes to (JSON output) rather than its own fields (CSV picks its columns from them)
function encodeBytes(records: any, serialized: boolean) {
	if (!records || typeof records !== 'object') return records;
	const asyncIterator = records[Symbol.asyncIterator];
	if (!asyncIterator && !records[Symbol.iterator]) return encodeBytesInRecord(records, serialized);
	const encoded: any = asyncIterator
		? { [Symbol.asyncIterator]: () => encodeAsyncSteps(records[Symbol.asyncIterator](), serialized) }
		: {
				*[Symbol.iterator]() {
					for (const record of records) yield encodeBytesInRecord(record, serialized);
				},
			};
	if (records.getColumns) encoded.getColumns = () => records.getColumns();
	Object.defineProperty(encoded, 'pendingAuth', { get: () => records.pendingAuth });
	return encoded;
}

// maps each step without adding a promise to a step the source already has in hand
function encodeAsyncSteps(iterator: any, serialized: boolean) {
	const encodeStep = (step: any) => {
		if (step.done) return step;
		try {
			return { done: false, value: encodeBytesInRecord(step.value, serialized) };
		} catch (error) {
			// the consumer stops reading after a failed step and never calls return; the step's own error is the one to report
			try {
				Promise.resolve(iterator.return?.()).catch(() => {});
			} catch {}
			throw error;
		}
	};
	const mapper: any = {
		next() {
			const step = iterator.next();
			return typeof step.then === 'function' ? step.then(encodeStep) : encodeStep(step);
		},
		return: (value?: any) => iterator.return?.(value) ?? { done: true, value },
	};
	// the consumer calls throw when it has one, and then does not call return, so it must reach the source's cleanup
	mapper.throw = (error?: any) =>
		iterator.throw ? iterator.throw(error) : Promise.resolve(mapper.return()).then(() => Promise.reject(error));
	return mapper;
}

function encodeBytesInRecord(record: any, serialized: boolean) {
	if (typeof record?.then === 'function') return record.then((row: any) => encodeBytesInRecord(row, serialized));
	if (!record || typeof record !== 'object' || Array.isArray(record)) return record;
	let source = record;
	if (serialized && typeof record.toJSON === 'function') source = record.toJSON();
	if (!source || typeof source !== 'object' || Array.isArray(source)) return source;
	let copied = false;
	for (const key of Object.keys(source)) {
		const value = source[key];
		let replacement;
		if (value instanceof Uint8Array) replacement = toTagged(value);
		else if (Array.isArray(value) && value.some((element) => element instanceof Uint8Array))
			replacement = indexedCopy(value, (element) => (element instanceof Uint8Array ? toTagged(element) : element));
		else continue;
		// toJSON can return the record itself or a frozen object
		if (!copied) {
			source = { ...source };
			// a hook that returned the record would be called again by the serializer
			if (typeof source.toJSON === 'function') delete source.toJSON;
			copied = true;
		}
		source[key] = replacement;
	}
	return source;
}

// indexed, so a subclass's species or iterator cannot change what is copied
function indexedCopy(array: any[], map: (element: any) => any) {
	const copy = new Array(array.length);
	for (let i = 0; i < array.length; i++) copy[i] = map(array[i]);
	return copy;
}

function toTagged(bytes: Uint8Array) {
	return { $base64: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64') };
}

/**
 * handles the core validation of the exportObject variable
 * @param exportObject
 * @returns {string}
 */
function exportCoreValidation(exportObject: any) {
	hdbLogger.trace('in exportCoreValidation');
	if (hdbUtils.isEmpty(exportObject.format)) {
		return 'format missing';
	}

	if (VALID_EXPORT_FORMATS.indexOf(exportObject.format) < 0) {
		return `format invalid. must be one of the following values: ${VALID_EXPORT_FORMATS.join(', ')}`;
	}

	let searchOperation = exportObject.search_operation.operation;
	if (hdbUtils.isEmpty(searchOperation)) {
		return 'search_operation.operation missing';
	}

	if (VALID_SEARCH_OPERATIONS.indexOf(searchOperation) < 0) {
		return `search_operation.operation must be one of the following values: ${VALID_SEARCH_OPERATIONS.join(', ')}`;
	}
}

let pSql;
/**
 * determines which search operation to perform and executes it.
 * @param exportObject
 */
async function getRecords(exportObject: any) {
	hdbLogger.trace('in getRecords');
	let operation;
	let errMsg = undefined;
	if (
		hdbCommon.isEmpty(exportObject.search_operation) ||
		hdbCommon.isEmptyOrZeroLength(exportObject.search_operation.operation)
	) {
		throw handleHDBError(new Error(), HDB_ERROR_MSGS.INVALID_VALUE('Search operation'), HTTP_STATUS_CODES.BAD_REQUEST);
	}
	switch (exportObject.search_operation.operation) {
		case 'search_by_value':
			operation = pSearchByValue;
			break;
		case 'search_by_hash':
			operation = pSearchByHash;
			break;
		case 'search_by_conditions':
			operation = search.searchByConditions;
			break;
		case 'sql': {
			if (!pSql) {
				const sql = loadRuntimeModule('sqlTranslator/index');
				pSql = promisify(sql.evaluateSQL);
			}
			operation = pSql;
			break;
		}
		default:
			errMsg = `Operation ${exportObject.search_operation.operation} is not support by export.`;
			hdbLogger.error(errMsg);
			throw handleHDBError(new Error(), errMsg, HTTP_STATUS_CODES.BAD_REQUEST);
	}

	//in order to validate the search function and invoke permissions we need to add the hdb_user to the searchOperation
	exportObject.search_operation.hdb_user = exportObject.hdb_user;

	return operation(exportObject.search_operation);
}
