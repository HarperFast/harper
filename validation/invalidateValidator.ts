import * as validator from './validationWrapper.ts';
import Joi from 'joi';
import { hdbTable, hdbDatabase } from './common_validators.ts';
import { recordIdValue } from './deleteValidator.ts';
import { STORED_VALUE_COMPARATORS, conditionOperator, conditionValue } from './conditionSchema.ts';

// `unknown(false)` overrides the wrapper's `allowUnknown`, so a search-only key is refused rather than ignored
const conditionLeaf = Joi.object({
	attribute: Joi.string().min(1).required(),
	comparator: Joi.string().valid(...STORED_VALUE_COMPARATORS),
	value: conditionValue,
}).unknown(false);

// the search refuses an `or` of one condition with a plain error, which would answer as a server fault
function conditionList(items: Joi.Schema) {
	return Joi.array()
		.min(1)
		.items(items)
		.when('operator', {
			is: 'or',
			then: Joi.array().min(2).messages({ 'array.min': "{#label} needs at least two conditions to join with 'or'" }),
		});
}

const conditionGroup = Joi.object({
	operator: conditionOperator,
	conditions: conditionList(Joi.link('#invalidateCondition')).required(),
})
	.unknown(false)
	.messages({ 'object.unknown': '{#label} is not allowed: a group of conditions can not name a related table' });

const condition = Joi.alternatives()
	.conditional(Joi.object({ conditions: Joi.exist() }).unknown(), { then: conditionGroup, otherwise: conditionLeaf })
	.id('invalidateCondition');

const searchControl = Joi.forbidden().messages({
	'any.unknown': '{#label} is not supported: invalidate acts on every record its ids or conditions select',
});

const invalidateSchema = Joi.object({
	schema: hdbDatabase,
	database: hdbDatabase,
	table: hdbTable,
	ids: Joi.array().items(recordIdValue),
	conditions: conditionList(condition),
	// no default here, which would make `operator` present beside `ids`; the search defaults it
	operator: Joi.string().valid('and', 'or').lowercase(),
	refresh: Joi.boolean(),
	limit: searchControl,
	offset: searchControl,
	sort: searchControl,
	get_attributes: searchControl,
	select: searchControl,
})
	.xor('ids', 'conditions')
	.with('operator', 'conditions')
	.messages({
		'object.missing': "Either 'ids' or 'conditions' is required",
		'object.xor': "Specify either 'ids' or 'conditions', not both",
	});

/** `value.refresh` is converted, so the CLI's and a form's `"true"` both select a refresh. */
export function validateInvalidateRequest(request: any) {
	return validator.validateAndConvertBySchema(request, invalidateSchema);
}
