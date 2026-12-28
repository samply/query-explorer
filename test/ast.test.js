import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseCriteria } from '../src/criteria.js';
import { toAst } from '../src/ast.js';

const ast = population => toAst(parseCriteria('context Patient\ndefine InInitialPopulation: ' + population));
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
  assert.equal(toAst(null), null);
  for (const condition of ["Patient.identifier = 'abc'", 'Patient.gender is null', 'Patient.birthDate < @2020-01-01',
    "Patient.name.given contains Upper('x')", "exists [Specimen]"]) {
    assert.equal(ast("Patient.gender = 'female' or (" + condition + ')'), null, condition);
  }
});
