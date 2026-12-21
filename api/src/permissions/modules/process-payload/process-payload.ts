import type { Accountability, Filter, Item, PermissionsAction } from '@directus/types';
import { parseFilter, validatePayload } from '@directus/utils';
import { FailedValidationError, joiValidationErrorItemToErrorExtensions } from '@directus/validation';
import { assign, difference, uniq } from 'lodash-es';
import { fetchPermissions } from '../../lib/fetch-permissions.js';
import { fetchPolicies } from '../../lib/fetch-policies.js';
import type { Context } from '../../types.js';
import { extractRequiredDynamicVariableContext } from '../../utils/extract-required-dynamic-variable-context.js';
import { fetchDynamicVariableData } from '../../utils/fetch-dynamic-variable-data.js';
import { contextHasDynamicVariables } from '../process-ast/utils/context-has-dynamic-variables.js';
import {
	createCollectionForbiddenError,
	createFieldsForbiddenError,
} from '../process-ast/utils/validate-path/create-error.js';
import { isFieldNullable } from './lib/is-field-nullable.js';

export interface ProcessPayloadOptions {
	accountability: Accountability;
	action: PermissionsAction;
	collection: string;
	payload: Item;
	nested: string[];
}

/**
 * @note this only validates the top-level fields. The expectation is that this function is called
 * for each level of nested insert separately
 */
export async function processPayload(options: ProcessPayloadOptions, context: Context) {
	let permissions;
	let permissionValidationRules: (Filter | null)[] = [];
	let payloadWithPresets = options.payload;

	let policies: string[] = [];

	if (!options.accountability.admin) {
		policies = await fetchPolicies(options.accountability, context);

		permissions = await fetchPermissions(
			{ action: options.action, policies, collections: [options.collection], accountability: options.accountability },
			context,
		);

		if (permissions.length === 0) {
			throw createCollectionForbiddenError('', options.collection);
		}

		const presets = permissions.map((permission) => permission.presets);

		payloadWithPresets = assign({}, ...presets, options.payload);

		// Permissions from different policies are alternatives: a permission only
		// constrains the payload when the fields it grants are actually needed.
		// If the permissions whose validation passes already grant every used
		// field, the validation of the remaining permissions must not forbid
		// the payload.
		const passingPermissions = permissions.filter(
			({ validation }) =>
				!validation ||
				Object.keys(validation).length === 0 ||
				validatePayload(validation, payloadWithPresets).length === 0,
		);

		const fieldsUsed = Object.keys(options.payload);

		const fieldsGrantedBy = (grants: typeof permissions) => uniq(grants.map(({ fields }) => fields ?? []).flat());

		const fieldsGrantedByPassing = fieldsGrantedBy(passingPermissions);

		const uncoveredFields = fieldsGrantedByPassing.includes('*') ? [] : difference(fieldsUsed, fieldsGrantedByPassing);

		if (uncoveredFields.length > 0) {
			const fieldsGrantedByAll = fieldsGrantedBy(permissions);

			const notAllowed = fieldsGrantedByAll.includes('*') ? [] : difference(fieldsUsed, fieldsGrantedByAll);

			if (notAllowed.length > 0) {
				throw createFieldsForbiddenError('', options.collection, notAllowed);
			}

			// The uncovered fields are only granted by permissions whose
			// validation fails, so surface those validation errors below.
			permissionValidationRules = permissions
				.filter((permission) => !passingPermissions.includes(permission))
				.map(({ validation }) => validation);
		}
	}

	const fields = Object.values(context.schema.collections[options.collection]?.fields ?? {});

	const fieldValidationRules: (Filter | null)[] = [];

	for (const field of fields) {
		if (!isFieldNullable(field)) {
			const isSubmissionRequired = options.action === 'create' && field.defaultValue === null;

			if (isSubmissionRequired) {
				fieldValidationRules.push({
					[field.field]: {
						_submitted: true,
					},
				});
			}

			fieldValidationRules.push({
				[field.field]: {
					_nnull: true,
				},
			});
		}

		if (field.validation) {
			const permissionContext = extractRequiredDynamicVariableContext(field.validation);

			const filterContext = contextHasDynamicVariables(permissionContext)
				? await fetchDynamicVariableData(
						{
							accountability: options.accountability,
							policies,
							dynamicVariableContext: permissionContext,
						},
						context,
					)
				: undefined;

			const validationFilter = parseFilter(field.validation, options.accountability, filterContext);

			fieldValidationRules.push(validationFilter);
		}
	}

	const validationRules = [...fieldValidationRules, ...permissionValidationRules].filter((rule): rule is Filter => {
		if (rule === null) return false;
		if (Object.keys(rule).length === 0) return false;
		return true;
	});

	if (validationRules.length > 0) {
		const validationErrors: InstanceType<typeof FailedValidationError>[] = [];

		validationErrors.push(
			...validatePayload({ _and: validationRules }, payloadWithPresets)
				.map((error) =>
					error.details.map(
						(details) => new FailedValidationError(joiValidationErrorItemToErrorExtensions(details, options.nested)),
					),
				)
				.flat(),
		);

		if (validationErrors.length > 0) throw validationErrors;
	}

	return payloadWithPresets;
}
