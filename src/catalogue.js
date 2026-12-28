// CQL paths and codes for BBMRI and MIABIS templates.
export const paths = new Map([
  ['Patient.gender', 'gender'], ['Patient.birthDate', 'date-of-birth'],
  ['Condition.code', 'diagnosis'], ['Condition.onset', 'date_of_diagnosis'],
  ['Observation.effective', 'date_of_diagnosis'], ['Specimen.type', 'sample_kind'],
  ['Specimen.collection.collected', 'sampling_date'],
  ['Specimen.collection.fastingStatus', 'fasting_status'],
]);

// A patient-level predicate alone cannot establish that a related record exists.
export const recordKeys = new Map([
  ['Specimen', new Set(['sample_kind', 'sampling_date', 'fasting_status', 'storage_temperature'])],
  ['Condition', new Set(['diagnosis', 'date_of_diagnosis', 'diagnosis_age_donor'])],
  ['Observation', new Set(['diagnosis', 'date_of_diagnosis', 'diagnosis_age_donor'])],
]);

export const observations = new Map([
  ['29463-7', 'body_weight'], ['39156-5', 'bmi'], ['72166-2', 'smoking_status'],
]);

export const extensions = new Map([
  ['https://fhir.bbmri.de/StructureDefinition/StorageTemperature', 'storage_temperature'],
  ['https://fhir.bbmri-eric.eu/StructureDefinition/miabis-sample-storage-temperature-extension', 'storage_temperature'],
]);

export const numericKeys = new Set(['donor_age', 'diagnosis_age_donor', 'body_weight', 'bmi']);
export const dateKeys = new Set(['date_of_diagnosis', 'sampling_date']);

// Reverse MIABIS code mappings only where the original selection is unique.
export const aliases = new Map([
  ['sample_kind', new Map([
    ['WholeBlood', 'whole-blood'], ['BuffyCoat', 'buffy-coat'], ['Plasma', 'blood-plasma'],
    ['Serum', 'blood-serum'], ['DNA', 'dna'], ['RNA', 'rna'], ['PBMC', 'peripheral-blood-cells-vital'],
    ['TissueFreshFrozen', 'tissue-frozen'], ['TissueFixed', 'tissue-ffpe'],
    ['BoneMarrowAspirate', 'bone-marrow'], ['CerebrospinalFluid', 'csf-liquor'],
    ['Urine', 'urine'], ['Saliva', 'saliva'], ['Faeces', 'stool-faeces'],
  ])],
  ['storage_temperature', new Map([
    ['RT', 'temperatureRoom'], ['-18to-35', 'temperature-18to-35'],
    ['-60to-85', 'temperature-60to-85'], ['Other', 'temperatureOther'],
  ])],
]);

export const ambiguousTemperatures = new Map([
  ['2to10', ['temperature2to10', 'four_degrees']],
  ['LN', ['temperatureGN', 'temperatureLN']],
]);

// Only a complete expansion within a single OR is evidence of a portal choice.
// In particular an isolated 'serum' must not become a broader query.
const expansions = new Map([
  ['blood-plasma', ['blood-plasma', 'plasma-edta', 'plasma-citrat', 'plasma-heparin', 'plasma-cell-free', 'plasma-other', 'plasma']],
  ['blood-serum', ['blood-serum', 'serum']],
  ['tissue-ffpe', ['tissue-ffpe', 'tumor-tissue-ffpe', 'normal-tissue-ffpe', 'other-tissue-ffpe', 'tissue-formalin']],
  ['tissue-frozen', ['tissue-frozen', 'tumor-tissue-frozen', 'normal-tissue-frozen', 'other-tissue-frozen']],
  ['dna', ['dna', 'cf-dna', 'g-dna']],
  ['tissue-other', ['tissue-other', 'tissue-paxgene-or-else', 'tissue']],
  ['derivative-other', ['derivative-other', 'derivative']],
  ['liquid-other', ['liquid-other', 'liquid']],
]);

export function collapseSamples(leaves) {
  const values = new Set(leaves.map(leaf => leaf.value));
  const sources = new Map();
  function collapse(key, codes) {
    if (codes.every(code => values.has(code))) {
      for (const code of codes) sources.set(code, key);
    }
  }
  for (const [key, codes] of expansions) collapse(key, codes);
  collapse('liquid-other', ['LiquidBiopsy', 'Sputum']);
  return [...new Set(leaves.map(({ value }) => sources.get(value) ?? value))]
    .map(value => ({ key: 'sample_kind', type: 'EQUALS', value }));
}
