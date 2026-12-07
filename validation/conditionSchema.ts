import Joi from 'joi';

// a leaf module: the validators that share these load inside import cycles, in an order that differs by entry point

/** The comparators that test a record's stored value, as opposed to a full-text index. */
export const STORED_VALUE_COMPARATORS = [
	'equals',
	'contains',
	'starts_with',
	'ends_with',
	'greater_than',
	'greater_than_equal',
	'less_than',
	'less_than_equal',
	'between',
	'not_equal',
] as const;

export const conditionOperator = Joi.string().valid('and', 'or').default('and').lowercase();

export const conditionValue = Joi.when('comparator', {
	switch: [
		{ is: 'equals', then: Joi.any() },
		{
			is: 'between',
			then: Joi.array()
				.items(Joi.alternatives([Joi.string(), Joi.number()]))
				.length(2),
		},
	],
	otherwise: Joi.alternatives(Joi.string(), Joi.number()),
}).required();
