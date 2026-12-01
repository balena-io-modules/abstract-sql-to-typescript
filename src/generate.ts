import type {
	AbstractSqlField,
	AbstractSqlModel,
	AbstractSqlTable,
	AnyTypeNodes,
	InNode,
	Relationship,
	RelationshipInternalNode,
	RelationshipLeafNode,
} from '@balena/abstract-sql-compiler';
import { sqlNameToODataName } from '@balena/odata-to-abstract-sql';
import { replaceResultTransformer, TemplateTag } from 'common-tags';

import packageJSON from '../package.json' with { type: 'json' };

type RequiredModelSubset = Pick<
	AbstractSqlModel,
	'tables' | 'relationships' | 'synonyms'
>;

export type Options = {
	convertSerialToInteger?: boolean;
};

const trimNL = new TemplateTag(
	replaceResultTransformer(/^[\r\n]*|[\r\n]*$/g, ''),
);

const replaceSerial = (s: string): string => s.replace(/serial$/i, 'Integer');

// Generates a single quoted string literal, using JSON.stringify to handle escaping
const toStringLiteral = (s: string): string =>
	`'${JSON.stringify(s).slice(1, -1).replaceAll('\\"', '"').replaceAll("'", "\\'")}'`;

const valueToLiteralType = ([type, value]: AnyTypeNodes):
	string | undefined => {
	if (
		(type === 'Text' || type === 'EmbeddedText') &&
		typeof value === 'string'
	) {
		return toStringLiteral(value);
	}
	if (
		(type === 'Integer' || type === 'Real' || type === 'Number') &&
		typeof value === 'number' &&
		Number.isFinite(value)
	) {
		return `${value}`;
	}
	if (type === 'Boolean' && typeof value === 'boolean') {
		return `${value}`;
	}
};

const modelNameToCamelCaseName = (s: string): string =>
	s
		.split(/[ -]/)
		.map((p) => p[0].toLocaleUpperCase() + p.slice(1))
		.join('');

const getReferencedInterface = (modelName: string, mode: Mode) =>
	`${modelNameToCamelCaseName(modelName)}['${mode}']`;

const sqlTypeToTypescriptType = (
	m: RequiredModelSubset,
	f: AbstractSqlField,
	mode: Mode,
	opts: Options,
): string => {
	if (!['ForeignKey', 'ConceptType'].includes(f.dataType) && f.checks) {
		const inChecks = f.checks.find(
			(checkTuple): checkTuple is InNode => checkTuple[0] === 'In',
		);
		if (inChecks) {
			const [, , ...allowedValues] = inChecks;
			const literalTypes = allowedValues.map(valueToLiteralType);
			// If any of the allowed values cannot be represented as a literal type then we fall back to the field's type
			if (literalTypes.every((literalType) => literalType != null)) {
				return literalTypes.join(' | ');
			}
		}
	}

	switch (f.dataType) {
		case 'ConceptType':
		case 'ForeignKey': {
			const referencedTable = m.tables[f.references!.resourceName];
			const referencedInterface = getReferencedInterface(
				referencedTable.name,
				mode,
			);
			const referencedFieldType = `${referencedInterface}['${sqlNameToODataName(f.references!.fieldName)}']`;
			if (mode === 'Write') {
				const referencedField = referencedTable.fields.find(
					({ fieldName }) => fieldName === f.references!.fieldName,
				);
				// If the referenced field is not writable (eg it is computed or the table has a definition) it won't
				// generate a write typing so we have to in-line it here as we cannot reference it
				if (
					referencedField != null &&
					!getWritableFields(referencedTable).some(
						({ fieldName }) => fieldName === referencedField.fieldName,
					)
				) {
					return sqlTypeToTypescriptType(m, referencedField, mode, opts);
				}
				return referencedFieldType;
			}

			const nullable = f.required ? '' : ' | []';
			return `{ __id: ${referencedFieldType} } | [${referencedInterface}]${nullable}`;
		}
		default:
			return `Types['${opts.convertSerialToInteger ? replaceSerial(f.dataType) : f.dataType}']['${mode}']`;
	}
};

const fieldToInterfaceProps = (
	key: string,
	m: RequiredModelSubset,
	f: AbstractSqlField,
	mode: Mode,
	opts: Options,
): string | undefined => {
	if (mode === 'Write' && f.computed != null) {
		// Computed terms cannot be written to
		return;
	}
	const nullable = f.required ? '' : ' | null';
	return `${sqlNameToODataName(key)}: ${sqlTypeToTypescriptType(
		m,
		f,
		mode,
		opts,
	)}${nullable};`;
};

const fieldsToInterfaceProps = (
	m: RequiredModelSubset,
	fields: AbstractSqlField[],
	mode: Mode,
	opts: Options,
): string[] =>
	fields
		.map((f) => fieldToInterfaceProps(f.fieldName, m, f, mode, opts))
		.filter((f) => f != null);

const getSynonyms = (
	s: string,
	inverseSynonyms: Record<string, string>,
): string[] => {
	const synonyms: string[] = [];
	for (const inverseSynonym of Object.keys(inverseSynonyms)) {
		if (s.includes(inverseSynonym)) {
			synonyms.push(s.replace(inverseSynonym, inverseSynonyms[inverseSynonym]));
		}
	}
	return synonyms;
};

const recurseRelationships = (
	m: RequiredModelSubset,
	relationships: Relationship,
	inverseSynonyms: Record<string, string>,
	mode: Mode,
	currentTable: AbstractSqlTable,
	parentKey: string,
	opts: Options,
): string[] =>
	Object.keys(relationships).flatMap((key) => {
		if (key === '$') {
			const [localField, referencedField] = (
				relationships as RelationshipLeafNode
			).$;
			if (referencedField != null) {
				if (currentTable.idField === localField) {
					const referencedTable = m.tables[referencedField[0]];
					if (referencedTable != null) {
						const referencedInterface = getReferencedInterface(
							referencedTable.name,
							mode,
						);
						const propDefinitons = [
							`${sqlNameToODataName(parentKey)}?: Array<${referencedInterface}>;`,
						];
						const synonyms = getSynonyms(parentKey, inverseSynonyms);
						if (synonyms.length > 0) {
							for (const synonym of synonyms) {
								propDefinitons.push(
									`${sqlNameToODataName(synonym)}?: Array<${referencedInterface}>;`,
								);
							}
						}
						return propDefinitons;
					}
				} else {
					const f = currentTable.fields.find(
						({ fieldName }) => fieldName === localField,
					)!;
					const propDefinitons: string[] = [];
					const addDefinition = (propName: string) => {
						// Only add the relationship if it doesn't directly match the field name to avoid duplicates
						if (f.fieldName !== propName) {
							const propDefiniton = fieldToInterfaceProps(
								propName,
								m,
								f,
								mode,
								opts,
							);
							if (propDefiniton != null) {
								propDefinitons.push(propDefiniton);
							}
						}
					};
					addDefinition(parentKey);
					const synonyms = getSynonyms(parentKey, inverseSynonyms);
					if (synonyms.length > 0) {
						for (const synonym of synonyms) {
							addDefinition(synonym);
						}
					}
					return propDefinitons;
				}
			}
			return [];
		}
		return recurseRelationships(
			m,
			(relationships as RelationshipInternalNode)[key],
			inverseSynonyms,
			mode,
			currentTable,
			`${parentKey}-${key}`,
			opts,
		);
	});

const relationshipsToInterfaceProps = (
	m: RequiredModelSubset,
	table: AbstractSqlTable,
	mode: Mode,
	opts: Options,
): string[] => {
	const relationships = m.relationships[table.resourceName];
	if (relationships == null) {
		return [];
	}
	return Object.keys(relationships).flatMap((key) => {
		// We skip `has` a the top level as we omit it by convention
		if (key === 'has') {
			return [];
		}
		const inverseSynonyms = Object.fromEntries(
			Object.entries(m.synonyms).map(([termForm, factType]) => [
				factType,
				termForm,
			]),
		);
		return recurseRelationships(
			m,
			relationships[key],
			inverseSynonyms,
			mode,
			table,
			key,
			opts,
		);
	});
};

const getWritableFields = (table: AbstractSqlTable): AbstractSqlField[] =>
	(table.definition != null
		? (table.modifyFields ?? [])
		: (table.modifyFields ?? table.fields)
	)
		// Computed fields cannot be written to
		.filter(({ computed }) => computed == null);

const tableToInterface = (
	m: RequiredModelSubset,
	table: AbstractSqlTable,
	opts: Options,
) => {
	const writableFields = getWritableFields(table);
	const writeType =
		writableFields.length === 0
			? // If there are no writable fields (eg there's a table definition) then we cannot write anything
				'Record<string, never>'
			: `{
		${fieldsToInterfaceProps(m, writableFields, 'Write', opts).join('\n\t\t')}
	}`;
	return trimNL`
export interface ${modelNameToCamelCaseName(table.name)} {
	IDField: '${table.idField}';
	Read: {
		${[
			...fieldsToInterfaceProps(m, table.fields, 'Read', opts),
			...relationshipsToInterfaceProps(m, table, 'Read', opts),
		].join('\n\t\t')}
	};
	Write: ${writeType};
}
`;
};

type Mode = 'Read' | 'Write';

export const abstractSqlToTypescriptTypes = (
	m: RequiredModelSubset,
	opts: Options = {},
): string => {
	return trimNL`
// These types were generated by @balena/abstract-sql-to-typescript v${packageJSON.version}

import type { Types } from '@balena/abstract-sql-to-typescript';

${Array.from(
	// Multiple tables can generate an identical interface, such as the versioned copies of tables that pinejs
	// translations add (eg `resource$v1`), and we only want to output it once
	new Set(Object.values(m.tables).map((t) => tableToInterface(m, t, opts))),
).join('\n\n')}

export default interface $Model {
${Object.keys(m.tables)
	.map(
		(tableName) =>
			`	${sqlNameToODataName(tableName)}: ${modelNameToCamelCaseName(m.tables[tableName].name)};`,
	)
	.join('\n')}
${Object.keys(m.synonyms).length > 0 ? '	// Synonyms' : ''}
${Object.keys(m.synonyms)
	.map(
		(synonym) =>
			`	${sqlNameToODataName(synonym)}: ${modelNameToCamelCaseName(m.tables[m.synonyms[synonym]].name)};`,
	)
	.join('\n')}
}
`;
};
