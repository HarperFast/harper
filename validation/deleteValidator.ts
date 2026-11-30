import * as validator from './validationWrapper.ts';
import Joi from 'joi';
import { hdbTable, hdbDatabase } from './common_validators.ts';

function isKeyPart(value: unknown): boolean {
	const type = typeof value;
	return type === 'string' || type === 'number' || type === 'bigint';
}

/**
 * Whether a caller-supplied id names one record. Anything else must not reach `Table.delete(id)`,
 * which reads an object as a query target (and a Date or `{}` as the whole table), a typed array
 * as a composite key of its bytes, and an array with an object part as an id prefix plus a query.
 * A one-element array addresses its element; null is a key part only beside another part.
 */
export function isRecordId(id: unknown): boolean {
	if (!Array.isArray(id)) return isKeyPart(id) && id === id;
	if (id.length < 2) return id.length === 1 && isKeyPart(id[0]) && id[0] === id[0];
	for (let i = 0; i < id.length; i++) {
		const part = id[i];
		if (part != null && typeof part !== 'boolean' && !isKeyPart(part)) return false;
	}
	return true;
}

// `{#label}` resolves to the offending field/index (e.g. `hash_values[0]` or `ids[0]`).
const hashValue = Joi.any()
	.custom((value, helpers) =>
		isRecordId(value) ? value : helpers.error(value == null ? 'recordId.null' : 'recordId.invalid')
	)
	.messages({
		'recordId.null': `{#label} must not contain null`,
		'recordId.invalid': `{#label} must be a primary key value: a string, a number, or an array of key parts`,
	});

const deleteSchema = Joi.object({
	schema: hdbDatabase,
	database: hdbDatabase,
	table: hdbTable,
	// `ids` replaces `hash_values` when both are given (dataLayer/delete.ts), so only it is checked.
	hash_values: Joi.when('ids', {
		is: Joi.exist(),
		then: Joi.any(),
		otherwise: Joi.array().items(hashValue).required(),
	}),
	ids: Joi.array().items(hashValue),
});

export default function (deleteObject: any) {
	return validator.validateBySchema(deleteObject, deleteSchema);
}
