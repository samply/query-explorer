// CQL paths and codes used by Focus's BBMRI and MIABIS templates.
export const paths = new Map([
  ['Patient.gender', 'gender'], ['Patient.birthDate', 'date-of-birth'],
  ['Condition.code', 'diagnosis'], ['Condition.onset', 'date-of-diagnosis'],
  ['Observation.effective', 'date-of-diagnosis'], ['Specimen.type', 'sample_kind'],
  ['Specimen.collection.collected', 'sampling_date'],
  ['Specimen.collection.fastingStatus', 'fasting_status'],
]);

// A patient-level predicate alone cannot establish that a related record exists.
export const recordKeys = new Map([
  ['Specimen', new Set(['sample_kind', 'sampling_date', 'fasting_status', 'storage_temperature'])],
  ['Condition', new Set(['diagnosis', 'date-of-diagnosis', 'age_at_diagnosis'])],
  ['Observation', new Set(['diagnosis', 'date-of-diagnosis', 'age_at_diagnosis'])],
]);

export const observations = new Map([
  ['29463-7', 'body_weight'], ['39156-5', 'bmi'], ['72166-2', 'smoking_status'],
]);

export const extensions = new Map([
  ['https://fhir.bbmri.de/StructureDefinition/StorageTemperature', 'storage_temperature'],
  ['https://fhir.bbmri-eric.eu/StructureDefinition/miabis-sample-storage-temperature-extension', 'storage_temperature'],
]);

export const numericKeys = new Set(['age', 'age_at_diagnosis', 'body_weight', 'bmi']);
export const dateKeys = new Set(['date-of-birth', 'date-of-diagnosis', 'sampling_date']);

// MIABIS codes with known BBMRI equivalents. Keep other codes as stored.
export const aliases = new Map([
  ['sample_kind', new Map([['Plasma', 'blood-plasma'], ['Serum', 'blood-serum'], ['WholeBlood', 'whole-blood']])],
  ['storage_temperature', new Map([['RT', 'temperatureRoom'], ['LN', 'temperatureLN']])],
]);
