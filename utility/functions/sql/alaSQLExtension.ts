/***
 * alaSQLExtension.js
 * purpose of this module is to hold custom functions for alasql
 */

import isEqual from 'lodash/isEqual.js';
import uniqWith from 'lodash/uniqWith.js';
import * as statistics from './statistics.ts';
import jsonata from 'jsonata';
import * as hdbUtils from '../../common_utils.ts';
import {
	aggregateReading,
	ExactProduct,
	ExactSum,
	exactMad,
	exactMedian,
	modeValues,
	textAsNumbers,
	type Numeric,
} from '../../../sqlEngine/expressions/numeric.ts';
export const distinct_array = (array) => {
	if (Array.isArray(array) && array.length > 1) {
		return uniqWith(array, isEqual);
	}

	return array;
};
// statistics.ts computes in doubles, so values holding a BigInt are computed exactly here
function withBigints(numbers: (values: any[]) => any, bigints: (values: any[]) => any) {
	return (values: any[]) => (values.some((value) => typeof value === 'bigint') ? bigints(values) : numbers(values));
}

// With no BigInt, text is read as the number it spells and text that spells none is dropped, as the new engine
// reads it; any other value is statistics.ts's to read.
function numeric(numbers: (values: any[]) => any, bigints: (values: any[]) => any) {
	return (values: any[]) => {
		let text = false;
		for (const value of values) {
			if (typeof value === 'bigint') return bigints(values);
			if (typeof value === 'string') text = true;
		}
		if (!text) return numbers(values);
		const read = textAsNumbers(values);
		return read.length === 0 ? null : numbers(read);
	};
}

// beside a BigInt, a value with no numeric reading is skipped, as the new engine skips it
function readings(values: any[]): Numeric[] {
	return values.map(aggregateReading).filter((reading) => reading === reading);
}

function exactMean(values: any[]): Numeric {
	const sum = new ExactSum();
	const numbers = readings(values);
	for (const value of numbers) sum.add(value);
	return sum.quotient(numbers.length);
}

function exactProduct(values: any[]): Numeric {
	const product = new ExactProduct();
	for (const value of readings(values)) product.multiply(value);
	return product.product();
}

export const mad = aggregateFunction.bind(
	null,
	numeric(statistics.mad, (values) => exactMad(readings(values)))
);
export const mean = aggregateFunction.bind(null, numeric(statistics.mean, exactMean));
export const mode = aggregateFunction.bind(null, withBigints(statistics.mode, modeValues));
export const prod = aggregateFunction.bind(null, numeric(statistics.prod, exactProduct));
export const median = aggregateFunction.bind(
	null,
	numeric(statistics.median, (values) => exactMedian(readings(values)))
);
export { searchJSON };
export default { distinct_array, searchJSON, mad, mean, mode, prod, median };

/***
 * handles the 3 pass loop for aggregates and executes the final calc with the passed in aggregator function
 * alasql's stages work like the following:
 * stage 1 is the very first record and requires you to return what is the array variable from then on
 * stage 2 occurs for every following row
 * stage 3 is where the processing occurs and returns the final result
 * @param calculationFunction - function to execute to perform the calculation
 * @param value - value per row
 * @param array - the aggregate list of values
 * @param stage - defines the stage in processing see description above
 * @returns {*}
 */
function aggregateFunction(calculationFunction, value, array, stage) {
	if (stage === 1) {
		if (value === null || value === undefined) {
			return [];
		}

		return [value];
	} else if (stage === 2) {
		if (value !== null && value !== undefined) {
			array.push(value);
		}
		return array;
	} else {
		if (array !== null && array !== undefined && array.length > 0) {
			return calculationFunction(array);
		}

		return null;
	}
}

/**
 * wrapper function that implements the JSONata library, which performs searches, transforms, etc... on JSON
 * @param {String} jsonataExpression - the JSONata expression to execute
 * @param {any} data - data which will be evaluated
 * @returns {any}
 */
function searchJSON(jsonataExpression, data) {
	if (typeof jsonataExpression !== 'string' || jsonataExpression.length === 0) {
		throw new Error('search json expression must be a non-empty string');
	}

	let alias = '__' + jsonataExpression + '__';

	if (hdbUtils.isEmpty(this.__ala__.res)) {
		this.__ala__.res = {};
	}

	if (hdbUtils.isEmpty(this.__ala__.res[alias])) {
		let expression = jsonata(jsonataExpression);
		this.__ala__.res[alias] = expression;
	}
	return this.__ala__.res[alias].evaluate(data);
}
