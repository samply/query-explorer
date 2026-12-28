import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseAst } from '../src/ast.js';

const ast = (population, before = '') => parseAst(`library Retrieve\nusing FHIR version '4.0.0'
codesystem icd10: 'http://hl7.org/fhir/sid/icd-10'\ncontext Patient\n${before}\ndefine InInitialPopulation:\n${population}\n`);
const or = (...children) => ({ operand: 'OR', children });
const and = (...children) => ({ operand: 'AND', children });
const equals = (key, ...values) => ({ key, ...or(...values.map(value => ({ key, type: 'EQUALS', value }))) });
const ranges = (key, ...values) => ({ key, ...or(...values.map(value => ({ key, type: 'BETWEEN', value }))) });

test('reconstructs Lens alternatives, selections and numeric bounds from Focus CQL', () => {
  assert.deepEqual(ast('true'), or());
  assert.deepEqual(ast(`(Patient.gender = 'male' and AgeInYears() between Ceiling(4) and Ceiling(100)
    and (exists [Specimen: Code 'Serum' from MiabisDetailedSampleType]
      or exists [Specimen: Code 'Plasma' from MiabisDetailedSampleType]))
    or (Patient.gender = 'female' and AgeInYears() <= Ceiling(60))`),
  or(and(equals('gender', 'male'), ranges('age', { min: 4, max: 100 }),
    equals('sample_kind', 'blood-serum', 'blood-plasma')),
  and(equals('gender', 'female'), ranges('age', { max: 60 }))));
  assert.deepEqual(ast("Patient.gender = 'male' or Patient.gender = 'female'"),
    or(and(equals('gender', 'male', 'female'))));
});

test('Lens range examples use numbers for weights and strings for dates', () => {
  assert.deepEqual(ast("exists from [Observation: Code '29463-7' from loinc] O where (O.value as Quantity) between 30 'kg' and 50 'kg'"),
    or(and(ranges('body_weight', { min: 30, max: 50 }))));
  assert.deepEqual(ast('Patient.birthDate between @2014-01-01 and @2024-01-01'),
    or(and(ranges('date-of-birth', { min: '2014-01-01', max: '2024-01-01' }))));
  assert.deepEqual(ast('Patient.birthDate >= @2014-01-01'),
    or(and(ranges('date-of-birth', { min: '2014-01-01' }))));
  assert.deepEqual(ast('AgeInYears() <= 10 or AgeInYears() >= 30'),
    or(and(ranges('age', { max: 10 }, { min: 30 }))));
});

test('preserves nested operators without distributing alternatives', () => {
  assert.deepEqual(ast("not (Patient.gender = 'male' or AgeInYears() >= 30)"),
    or(and({ operand: 'NOT', children: [or(equals('gender', 'male'), ranges('age', { min: 30 }))] })));
});

test('an unsupported criterion invalidates the entire AST, including in an alternative', () => {
  assert.equal(parseAst('library X'), null);
  for (const condition of ["Patient.identifier = 'abc'", 'Patient.gender is null', 'Patient.birthDate < @2020-01-01',
    "Patient.name.given contains Upper('x')", "exists [Specimen]"]) {
    assert.equal(ast("Patient.gender = 'female' or (" + condition + ')'), null, condition);
  }
});

test('translates the Focus BBMRI templates', () => {
  const diagnosis = code => `((exists[Condition: Code '${code}' from icd10]) or (exists[Condition: Code '${code}' from icd10gm]))`;
  assert.deepEqual(
    ast(`((((Patient.gender = 'male') or (Patient.gender = 'female'))) and ((${diagnosis('C41')}) or (${diagnosis('C50')})) and (( AgeInYears() between Ceiling(10) and Ceiling(90))))
      or ((exists from [Specimen] S\nwhere FHIRHelpers.ToDateTime(S.collection.collected)  >= @2015-01-01 ) and ( exists [Specimen: Code 'dna' from SampleMaterialType]))`),
    or(
      and(equals('gender', 'male', 'female'), equals('diagnosis', 'C41', 'C50'), ranges('age', { min: 10, max: 90 })),
      and(ranges('sampling_date', { min: '2015-01-01' }), equals('sample_kind', 'dna'))));
  assert.deepEqual(ast("exists from [Condition] C\nwhere AgeInYearsAt(FHIRHelpers.ToDateTime(C.onset))  <= Ceiling(60)"),
    or(and(ranges('age_at_diagnosis', { max: 60 }))));
  assert.deepEqual(ast("exists from [Observation: Code '29463-7' from loinc] O\nwhere ((O.value as Quantity) < 10 'kg' and (O.value as Quantity) > 90 'kg')"),
    null);
  assert.deepEqual(ast("exists from [Observation: Code '72166-2' from loinc] O\nwhere O.value.coding.code contains 'Smoker' "),
    or(and(equals('smoking_status', 'Smoker'))));
  assert.deepEqual(ast("exists from [Specimen] S\nwhere S.collection.fastingStatus.coding.code contains 'Sober' "),
    or(and(equals('fasting_status', 'Sober'))));
  assert.deepEqual(ast("exists from [Specimen] S where (S.extension.where(url='https://fhir.bbmri.de/StructureDefinition/StorageTemperature').value.coding contains Code 'four_degrees' from StorageTemperature) "),
    or(and(equals('storage_temperature', 'four_degrees'))));
});

test('translates the Focus MIABIS templates', () => {
  assert.deepEqual(ast("((exists from [Observation] O where (O.value as CodeableConcept).coding.where(system = 'http://hl7.org/fhir/sid/icd-10').code contains 'C41') or (exists[Condition: Code 'C41' from icd10]))"),
    or(and(equals('diagnosis', 'C41'))));
  assert.deepEqual(ast('((exists from [Observation] O where FHIRHelpers.ToDateTime(O.effective as FHIR.dateTime) between @2020-01-01 and @2021-01-01) or (exists from [Condition] C where FHIRHelpers.ToDateTime(C.onset) between @2020-01-01 and @2021-01-01))'),
    or(and(ranges('date-of-diagnosis', { min: '2020-01-01', max: '2021-01-01' }))));
  assert.deepEqual(ast('((exists from [Observation] O where AgeInYearsAt(FHIRHelpers.ToDateTime(O.effective as FHIR.dateTime)) between Ceiling(1) and Ceiling(2)) or (exists from [Condition] C where AgeInYearsAt(FHIRHelpers.ToDateTime(C.onset)) between Ceiling(1) and Ceiling(2)))'),
    or(and(ranges('age_at_diagnosis', { min: 1, max: 2 }))));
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
    or(and(ranges('age', { min: 18 }))));
  assert.deepEqual(ast('Patient.birthDate <= Today', 'define Today: @2025-05-27'),
    or(and(ranges('date-of-birth', { max: '2025-05-27' }))));
});

test('rejects record requirements that a Lens predicate would lose', () => {
  assert.equal(ast("exists [Specimen] S where Patient.gender = 'female'"), null);
  assert.equal(ast("exists [Specimen: Code 'dna' from SampleMaterialType] S where S.collection.collected >= @2020-01-01"), null);
});
