import * as validator from './validationWrapper.ts';
import Joi from 'joi';
import { hdbTable, hdbDatabase } from './common_validators.ts';
import { recordIdValue } from './deleteValidator.ts';

const invalidateSchema = Joi.object({
	schema: hdbDatabase,
	database: hdbDatabase,
	table: hdbTable,
	// dataLayer callers copy `hash_values` into `ids` first (resources/invalidateOperation.ts)
	ids: Joi.array().items(recordIdValue).required(),
	refresh: Joi.boolean(),
});

/** `value.refresh` is converted, so the CLI's and a form's `"true"` both select a refresh. */
export function validateInvalidateRequest(request: any) {
	return validator.validateAndConvertBySchema(request, invalidateSchema);
}
