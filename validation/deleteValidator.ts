import * as validator from './validationWrapper.ts';
import Joi from 'joi';
import { hdbTable, hdbDatabase } from './common_validators.ts';

function isKeyPart(value: unknown): boolean {
	const type = typeof value;
	return type === 'string' || type === 'bigint' || (type === 'number' && value === value);
}

/**
 * `Table.delete(id)` reads any other value as a query or as a different key (resources/DESIGN.md).
 * Null and booleans are key parts only beside another part.
 */
export function isRecordId(id: unknown): boolean {
	if (!Array.isArray(id)) return isKeyPart(id);
	if (id.length < 2) return id.length === 1 && isKeyPart(id[0]);
	for (let i = 0; i < id.length; i++) {
		const part = id[i];
		if (part !== null && typeof part !== 'boolean' && !isKeyPart(part)) return false;
	}
	return true;
}

/** A primary key value, as `Table.delete(id)` and `Table.invalidate(id)` read one. */
export const recordIdValue = Joi.any()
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
		otherwise: Joi.array().items(recordIdValue).required(),
	}),
	ids: Joi.array().items(recordIdValue),
});

export default function (deleteObject: any) {
	return validator.validateBySchema(deleteObject, deleteSchema);
}
