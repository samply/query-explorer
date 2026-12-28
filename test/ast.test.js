import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseQuery } from '../src/ast.js';

const parseAst = cql => parseQuery(cql).ast;
const ast = (population, before = '') => parseAst(`library Retrieve\nusing FHIR version '4.0.0'
codesystem icd10: 'http://hl7.org/fhir/sid/icd-10'\ncontext Patient\n${before}\ndefine InInitialPopulation:\n${population}\n`);
const or = (...children) => ({ operand: 'OR', children });
const and = (...children) => ({ operand: 'AND', children });
const equals = (key, ...values) => ({ key, ...or(...values.map(value => ({ key, type: 'EQUALS', value }))) });
const ranges = (key, ...values) => ({ key, ...or(...values.map(value => ({ key, type: 'BETWEEN', value }))) });

test('reconstructs alternatives, selections and numeric bounds from CQL', () => {
  assert.deepEqual(ast('true'), or());
  assert.deepEqual(ast(`(Patient.gender = 'male' and AgeInYears() between Ceiling(4) and Ceiling(100)
    and (exists [Specimen: Code 'Serum' from MiabisDetailedSampleType]
      or exists [Specimen: Code 'Plasma' from MiabisDetailedSampleType]))
    or (Patient.gender = 'female' and AgeInYears() <= Ceiling(60))`),
  or(and(equals('gender', 'male'), ranges('donor_age', { min: 4, max: 100 }),
    equals('sample_kind', 'blood-serum', 'blood-plasma')),
  and(equals('gender', 'female'), ranges('donor_age', { max: 60 }))));
  assert.deepEqual(ast("Patient.gender = 'male' or Patient.gender = 'female'"),
    or(and(equals('gender', 'male', 'female'))));
});

test('range examples use numbers for weights and strings for dates', () => {
  assert.deepEqual(ast("exists from [Observation: Code '29463-7' from loinc] O where (O.value as Quantity) between 30 'kg' and 50 'kg'"),
    or(and(ranges('body_weight', { min: 30, max: 50 }))));
  assert.equal(ast('Patient.birthDate between @2014-01-01 and @2024-01-01'), null);
  assert.deepEqual(ast('exists [Condition] C where C.onset >= @2014-01-01'),
    or(and(ranges('date_of_diagnosis', { min: '2014-01-01' }))));
  assert.equal(ast('exists [Condition] C where C.onset >= @2026-02-30'), null);
  assert.deepEqual(ast('AgeInYears() <= 10 or AgeInYears() >= 30'),
    or(and(ranges('donor_age', { max: 10 }, { min: 30 }))));
});

test('preserves nested operators without distributing alternatives', () => {
  assert.deepEqual(ast("not (Patient.gender = 'male' or AgeInYears() >= 30)"),
    or(and({ operand: 'NOT', children: [or(equals('gender', 'male'), ranges('donor_age', { min: 30 }))] })));
});

test('an unsupported criterion invalidates the entire AST, including in an alternative', () => {
  assert.equal(parseAst('library X'), null);
  for (const condition of ["Patient.identifier = 'abc'", 'Patient.gender is null', 'Patient.birthDate < @2020-01-01',
    "Patient.name.given contains Upper('x')", "exists [Specimen]"]) {
    assert.equal(ast("Patient.gender = 'female' or (" + condition + ')'), null, condition);
  }
});

test('translates BBMRI templates', () => {
  const diagnosis = code => `((exists[Condition: Code '${code}' from icd10]) or (exists[Condition: Code '${code}' from icd10gm]))`;
  assert.deepEqual(
    ast(`((((Patient.gender = 'male') or (Patient.gender = 'female'))) and ((${diagnosis('C41')}) or (${diagnosis('C50')})) and (( AgeInYears() between Ceiling(10) and Ceiling(90))))
      or ((exists from [Specimen] S\nwhere FHIRHelpers.ToDateTime(S.collection.collected)  >= @2015-01-01 ) and ( exists [Specimen: Code 'dna' from SampleMaterialType]))`),
    or(
      and(equals('gender', 'male', 'female'), equals('diagnosis', 'C41', 'C50'), ranges('donor_age', { min: 10, max: 90 })),
      and(ranges('sampling_date', { min: '2015-01-01' }), equals('sample_kind', 'dna'))));
  assert.deepEqual(ast("exists from [Condition] C\nwhere AgeInYearsAt(FHIRHelpers.ToDateTime(C.onset))  <= Ceiling(60)"),
    or(and(ranges('diagnosis_age_donor', { max: 60 }))));
  assert.deepEqual(ast("exists from [Observation: Code '29463-7' from loinc] O\nwhere ((O.value as Quantity) < 10 'kg' and (O.value as Quantity) > 90 'kg')"),
    null);
  assert.deepEqual(ast("exists from [Observation: Code '72166-2' from loinc] O\nwhere O.value.coding.code contains 'Smoker' "),
    or(and(equals('smoking_status', 'Smoker'))));
  assert.deepEqual(ast("exists from [Specimen] S\nwhere S.collection.fastingStatus.coding.code contains 'Sober' "),
    or(and(equals('fasting_status', 'Sober'))));
  assert.deepEqual(ast("exists from [Specimen] S where (S.extension.where(url='https://fhir.bbmri.de/StructureDefinition/StorageTemperature').value.coding contains Code 'four_degrees' from StorageTemperature) "),
    or(and(equals('storage_temperature', 'four_degrees'))));
});

test('translates MIABIS templates', () => {
  assert.deepEqual(ast("((exists from [Observation] O where (O.value as CodeableConcept).coding.where(system = 'http://hl7.org/fhir/sid/icd-10').code contains 'C41') or (exists[Condition: Code 'C41' from icd10]))"),
    or(and(equals('diagnosis', 'C41'))));
  assert.deepEqual(ast('((exists from [Observation] O where FHIRHelpers.ToDateTime(O.effective as FHIR.dateTime) between @2020-01-01 and @2021-01-01) or (exists from [Condition] C where FHIRHelpers.ToDateTime(C.onset) between @2020-01-01 and @2021-01-01))'),
    or(and(ranges('date_of_diagnosis', { min: '2020-01-01', max: '2021-01-01' }))));
  assert.deepEqual(ast('((exists from [Observation] O where AgeInYearsAt(FHIRHelpers.ToDateTime(O.effective as FHIR.dateTime)) between Ceiling(1) and Ceiling(2)) or (exists from [Condition] C where AgeInYearsAt(FHIRHelpers.ToDateTime(C.onset)) between Ceiling(1) and Ceiling(2)))'),
    or(and(ranges('diagnosis_age_donor', { min: 1, max: 2 }))));
  assert.deepEqual(ast("exists from [Specimen] S where (exists from S.processing P where (exists from P.extension E where E.url = 'https://fhir.bbmri-eric.eu/StructureDefinition/miabis-sample-storage-temperature-extension' and (E.value as CodeableConcept).coding.code contains 'RT'))"),
    or(and(equals('storage_temperature', 'temperatureRoom'))));
});

test('follows definitions in handwritten checks', () => {
  assert.deepEqual(ast('exists Missing', `define Missing:
    [Specimen] S where S.subject.reference = 'Patient/' + Patient.id
      and not exists (S.extension E where E.url = 'https://fhir.bbmri.de/StructureDefinition/Custodian')`),
    null);
  assert.deepEqual(ast('NoSample', "define NoSample: not exists ([Specimen] S where S.subject.reference = 'Patient/' + Patient.id)"),
    null);
  assert.deepEqual(ast("Patient.gender is null or Patient.gender !~ 'male' and Patient.gender !~ 'female'"),
    null);
  assert.deepEqual(ast('exists [Patient] P where P.birthDate < @1900-01-01 or P.birthDate > Today', 'define Today: @2025-05-27'),
    null);
});

test('rejects unsupported, cyclic and oversized expressions', () => {
  assert.equal(parseAst('library X\ndefine Other: true'), null);
  assert.deepEqual(ast("Patient.gender = 'male' and Patient.name.given contains Upper('x')"),
    null);
  assert.deepEqual(ast("Patient.gender = 'a or \\'b\\' and (c'"), or(and(equals('gender', "a or 'b' and (c"))));
  assert.deepEqual(ast('Loop', 'define Loop: Loop'), null);
  assert.equal(ast('((true)'), null);
  assert.deepEqual(ast('('.repeat(50_000) + 'true' + ')'.repeat(50_000)), or());
  assert.equal(ast('not '.repeat(50_000) + 'true'), null);
  const doubling = Array.from({ length: 40 }, (_, i) => `define D${i}: D${i + 1} and D${i + 1}`).join('\n');
  assert.equal(ast('D0', doubling), null);
});

test('resolves named codes and bounds without relying on display labels', () => {
  assert.deepEqual(ast('exists [Condition: Tumor]', "code Tumor: 'C50' from icd10"),
    or(and(equals('diagnosis', 'C50'))));
  assert.deepEqual(ast('Adult', 'define Adult: AgeInYears() >= Ceiling(17.5)'),
    or(and(ranges('donor_age', { min: 18 }))));
  const query = parseQuery('define Today: @2025-05-27\ndefine InInitialPopulation: Patient.birthDate <= Today');
  assert.equal(query.ast, null);
  assert.equal(query.display.value, '2025-05-27');
});

test('rejects record requirements that a Lens predicate would lose', () => {
  assert.equal(ast("exists [Specimen] S where Patient.gender = 'female'"), null);
  assert.equal(ast("exists [Specimen: Code 'dna' from SampleMaterialType] S where S.collection.collected >= @2020-01-01"), null);
});

test('reverses MIABIS codes and collapses only complete sample expansions in the same OR', () => {
  const sample = code => `exists [Specimen: Code '${code}' from MiabisDetailedSampleType]`;
  const any = (...codes) => ast(codes.map(sample).join(' or '));
  assert.deepEqual(any('TissueFixed', 'DNA', 'PBMC', 'BuffyCoat', 'TissueFreshFrozen', 'RNA'),
    or(and(equals('sample_kind', 'tissue-ffpe', 'dna', 'peripheral-blood-cells-vital', 'buffy-coat', 'tissue-frozen', 'rna'))));
  assert.deepEqual(any('LiquidBiopsy', 'Sputum'), or(and(equals('sample_kind', 'liquid-other'))));
  assert.deepEqual(any('serum'), or(and(equals('sample_kind', 'serum'))));
  assert.deepEqual(any('dna', 'cf-dna'), or(and(equals('sample_kind', 'dna', 'cf-dna'))));
  assert.deepEqual(ast(sample('blood-serum') + ' and ' + sample('serum')),
    or(and(equals('sample_kind', 'blood-serum'), equals('sample_kind', 'serum'))));
});

test('ambiguous MIABIS temperatures preserve the stored code and both candidates for display only', () => {
  for (const [code, options] of [['LN', ['temperatureGN', 'temperatureLN']], ['2to10', ['temperature2to10', 'four_degrees']]]) {
    const query = parseQuery(`define InInitialPopulation: Patient.gender = 'female' and
      (exists from [Specimen] S where (exists from S.processing P where (exists from P.extension E where
        E.url = 'https://fhir.bbmri-eric.eu/StructureDefinition/miabis-sample-storage-temperature-extension'
        and (E.value as CodeableConcept).coding.code contains '${code}')))`);
    assert.equal(query.ast, null);
    assert.equal(query.display.operand, 'AND');
    assert.deepEqual(query.display.children[1].children[0].value, { code, options });
  }
});

test('accepts BMI units without repairing inverted comparisons or accepting mismatched units', () => {
  const bmi = "exists [Observation: Code '39156-5' from loinc] O where ";
  assert.deepEqual(ast(bmi + "(O.value as Quantity) between 18.5 'kg/m2' and 25 'kg/m2'"),
    or(and(ranges('bmi', { min: 18.5, max: 25 }))));
  assert.equal(ast(bmi + "(O.value as Quantity) >= 20 'kg'"), null);
  const inverted = parseQuery('define InInitialPopulation: ' + bmi +
    "((O.value as Quantity) < 10 'kg/m2' and (O.value as Quantity) > 100 'kg/m2')");
  assert.equal(inverted.ast, null);
  assert.deepEqual(inverted.display.children[0].children.map(c => [c.check, c.value]), [['<', 10], ['>', 100]]);
});

test('quality checks retain record scope and distinguish missing fields from missing records', () => {
  const { ast, display } = parseQuery(`define NoSample: not exists ([Specimen] S where S.subject.reference = 'Patient/' + Patient.id)
    define Missing: [Specimen] S where S.subject.reference = 'Patient/' + Patient.id
      and not exists (S.extension E where E.url = 'https://fhir.bbmri.de/StructureDefinition/Custodian')
    define InInitialPopulation: NoSample or exists Missing or not Patient.gender.exists()`);
  assert.equal(ast, null);
  assert.equal(display.operand, 'OR');
  assert.deepEqual(display.children.map(node => [node.field, node.check]),
    [['specimen', 'absent'], ['specimen', 'exists'], ['gender', 'missing']]);
  assert.equal(display.children[1].children[0].field, 'Custodian');
  assert.equal(display.children[1].children[0].check, 'missing');
});

test('query aliases are matched literally, whatever characters they contain', () => {
  const temperature = alias => ast(`exists from [Specimen] S where (exists from S.extension ${alias} where
    ${alias}.url = 'https://fhir.bbmri.de/StructureDefinition/StorageTemperature'
    and (${alias}.value as CodeableConcept).coding.code contains 'temperatureLN')`);
  const expected = or(and(equals('storage_temperature', 'temperatureLN')));
  assert.deepEqual(temperature('E'), expected);
  const present = alias => parseQuery(`define InInitialPopulation: exists Patient.extension ${alias} where ${alias}.url = 'urn:x/Custodian'`);
  for (const alias of ['E', '"my ext"', '"a.b*("']) assert.equal(present(alias).display.field, 'Custodian', alias);
  assert.deepEqual(parseQuery('define InInitialPopulation: exists Patient.extension "a.b*(" where true'), { ast: null });
  assert.deepEqual(parseQuery(`define InInitialPopulation: exists Patient.extension ".*" where E.url = 'urn:x/Custodian'`), { ast: null });
});

test('oversized CQL is not parsed', () => {
  const query = size => "define InInitialPopulation: Patient.gender = 'male'".padEnd(size);
  assert.ok(parseAst(query(1_000_000)));
  assert.equal(parseAst(query(1_000_001)), null);
});
