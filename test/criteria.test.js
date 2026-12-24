import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseCriteria } from '../src/criteria.js';

const parse = (population, before = '') => parseCriteria(`library Retrieve\nusing FHIR version '4.0.0'
codesystem icd10: 'http://hl7.org/fhir/sid/icd-10'\ncontext Patient\n${before}\ndefine InInitialPopulation:\n${population}\n`);
const is = (attribute, ...values) => ({ type: 'attribute', attribute, operator: 'is', values });
const attribute = (name, operator, values = [], unit) => ({ type: 'attribute', attribute: name, operator, values, ...unit && { unit } });
const unknown = cql => ({ type: 'unknown', cql });

test('translates the Focus BBMRI templates', () => {
  const diagnosis = code => `((exists[Condition: Code '${code}' from icd10]) or (exists[Condition: Code '${code}' from icd10gm]))`;
  assert.deepEqual(parse('true'), { type: 'everyone' });
  assert.deepEqual(
    parse(`((((Patient.gender = 'male') or (Patient.gender = 'female'))) and ((${diagnosis('C41')}) or (${diagnosis('C50')})) and (( AgeInYears() between Ceiling(10) and Ceiling(90))))
      or ((exists from [Specimen] S\nwhere FHIRHelpers.ToDateTime(S.collection.collected)  >= @2015-01-01 ) and ( exists [Specimen: Code 'dna' from SampleMaterialType]))`),
    { type: 'any', children: [
      { type: 'all', children: [is('Gender', 'male', 'female'), is('Diagnosis', 'C41', 'C50'), attribute('Age', 'between', ['10', '90'], 'years')] },
      { type: 'all', children: [attribute('Sampling date', 'on or after', ['2015-01-01']), is('Sample type', 'dna')] },
    ] });
  assert.deepEqual(parse("exists from [Condition] C\nwhere AgeInYearsAt(FHIRHelpers.ToDateTime(C.onset))  <= Ceiling(60)"),
    attribute('Age at diagnosis', 'at most', ['60'], 'years'));
  assert.deepEqual(parse("exists from [Observation: Code '29463-7' from loinc] O\nwhere ((O.value as Quantity) < 10 'kg' and (O.value as Quantity) > 90 'kg')"),
    { type: 'all', children: [attribute('Body weight', 'less than', ['10 kg']), attribute('Body weight', 'more than', ['90 kg'])] });
  assert.deepEqual(parse("exists from [Observation: Code '72166-2' from loinc] O\nwhere O.value.coding.code contains 'Smoker' "), is('Smoking status', 'Smoker'));
  assert.deepEqual(parse("exists from [Specimen] S\nwhere S.collection.fastingStatus.coding.code contains 'Sober' "), is('Fasting status', 'Sober'));
  assert.deepEqual(parse("exists from [Specimen] S where (S.extension.where(url='https://fhir.bbmri.de/StructureDefinition/StorageTemperature').value.coding contains Code 'four_degrees' from StorageTemperature) "),
    is('Storage temperature', 'four_degrees'));
});

test('translates the Focus MIABIS templates', () => {
  assert.deepEqual(parse("((exists from [Observation] O where (O.value as CodeableConcept).coding.where(system = 'http://hl7.org/fhir/sid/icd-10').code contains 'C41') or (exists[Condition: Code 'C41' from icd10]))"),
    is('Diagnosis', 'C41'));
  assert.deepEqual(parse('((exists from [Observation] O where FHIRHelpers.ToDateTime(O.effective as FHIR.dateTime) between @2020-01-01 and @2021-01-01) or (exists from [Condition] C where FHIRHelpers.ToDateTime(C.onset) between @2020-01-01 and @2021-01-01))'),
    attribute('Date of diagnosis', 'between', ['2020-01-01', '2021-01-01']));
  assert.deepEqual(parse('((exists from [Observation] O where AgeInYearsAt(FHIRHelpers.ToDateTime(O.effective as FHIR.dateTime)) between Ceiling(1) and Ceiling(2)) or (exists from [Condition] C where AgeInYearsAt(FHIRHelpers.ToDateTime(C.onset)) between Ceiling(1) and Ceiling(2)))'),
    attribute('Age at diagnosis', 'between', ['1', '2'], 'years'));
  assert.deepEqual(parse("exists from [Specimen] S where (exists from S.processing P where (exists from P.extension E where E.url = 'https://fhir.bbmri-eric.eu/StructureDefinition/miabis-sample-storage-temperature-extension' and (E.value as CodeableConcept).coding.code contains 'RT'))"),
    is('Storage temperature', 'RT'));
});

test('follows definitions in handwritten checks', () => {
  assert.deepEqual(parse('exists Missing', `define Missing:
    [Specimen] S where S.subject.reference = 'Patient/' + Patient.id
      and not exists (S.extension E where E.url = 'https://fhir.bbmri.de/StructureDefinition/Custodian')`),
  { type: 'record', record: 'Sample', children: [attribute('Custodian', 'is missing')] });
  assert.deepEqual(parse('NoSample', "define NoSample: not exists ([Specimen] S where S.subject.reference = 'Patient/' + Patient.id)"),
    { type: 'not', children: [{ type: 'record', record: 'Sample', children: [] }] });
  assert.deepEqual(parse("Patient.gender is null or Patient.gender !~ 'male' and Patient.gender !~ 'female'"),
    { type: 'any', children: [attribute('Gender', 'is missing'),
      { type: 'all', children: [attribute('Gender', 'is not', ['male']), attribute('Gender', 'is not', ['female'])] }] });
  assert.deepEqual(parse('exists [Patient] P where P.birthDate < @1900-01-01 or P.birthDate > Today', 'define Today: @2025-05-27'),
    { type: 'any', children: [attribute('Birth date', 'before', ['1900-01-01']), attribute('Birth date', 'after', ['2025-05-27'])] });
});

test('passes through what it cannot interpret', () => {
  assert.equal(parseCriteria('library X\ndefine Other: true'), null);
  assert.deepEqual(parse("Patient.gender = 'male' and Patient.name.given contains Upper('x')"),
    { type: 'all', children: [is('Gender', 'male'), unknown("Patient.name.given contains Upper('x')")] });
  assert.deepEqual(parse("Patient.gender = 'a or \\'b\\' and (c'"), is('Gender', "a or 'b' and (c"));
  assert.deepEqual(parse('Loop', 'define Loop: Loop'), unknown('Loop'));
  assert.equal(parse('((true)').type, 'unknown');
  assert.equal(parse('('.repeat(50_000) + 'true' + ')'.repeat(50_000)).type, 'everyone');
  assert.equal(parse('not '.repeat(50_000) + 'true').type, 'unknown');
  const doubling = Array.from({ length: 40 }, (_, i) => `define D${i}: D${i + 1} and D${i + 1}`).join('\n');
  assert.equal(parse('D0', doubling).type, 'unknown');
});
