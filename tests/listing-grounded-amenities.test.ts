import { sanitizeListingFacts } from '../src/modules/parser/listing-extraction';
import { validateCanonicalListingBatch } from '../src/modules/parser/canonical-listing-extractor';

const candidate = {
  is_supported_listing: true, rejection_reason: null,
  title_en: 'Apartment for Rent', description_en: 'An apartment is available.',
  price: 220, currency: 'USD', category: 'apartment', property_type: 'Apartment',
  bedrooms: null, bathrooms: null, city: null, sangkat: null,
  explicit_location: null, landmarks: [], marketing_landmarks: [],
  min_lease_months: 6, lease_term_text: null,
  deposit_amount: 220, deposit_months: 1, has_pool: null,
  electricity_type: null, electricity_rate: null, water_type: null,
  water_rate: null, cleaning: null, restrictions: [], pet_friendly: null,
  discovered_amenities: ['free_wifi', 'car_parking', 'motorbike_parking', 'ac_all_rooms', 'air_conditioner'],
};

describe('source-grounded optional property facts', () => {
  // Synthetic fixtures based on the verified recall gaps, not original ads.
  test.each([
    ['Villa for rent. Includes washing machines.', 'washing_machine'],
    ['Villa for rent. Amenities: AC.', 'air_conditioner'],
    ['Villa for rent. ម៉ាស៊ីនត្រជាក់', 'air_conditioner'],
    ['Villa for rent. Есть кондиционеры.', 'air_conditioner'],
    ['Villa for rent. Стиральная машина.', 'washing_machine'],
  ])('recovers explicitly stated appliances from %s', (source, amenity) => {
    expect(sanitizeListingFacts({ ...candidate, discovered_amenities: [] }, source)?.discovered_amenities)
      .toEqual([amenity]);
    expect(sanitizeListingFacts({ ...candidate, discovered_amenities: [amenity] }, source)?.discovered_amenities)
      .toEqual([amenity]);
  });

  test.each([
    'Villa for rent. No washing machines or AC.',
    'Villa for rent. Washing machine and AC not included.',
    'Villa for rent. AC optional.',
    'Villa for rent. Another unit has AC and washing machines.',
    'Villa for rent. AC 220V power supply.',
    'Villa for rent. Без кондиционера и стиральной машины.',
  ])('does not recover ambiguous, absent or unrelated appliances from %s', (source) => {
    expect(sanitizeListingFacts({ ...candidate, discovered_amenities: ['air_conditioner', 'washing_machine'] }, source)
      ?.discovered_amenities).toEqual([]);
  });

  test('does not recover appliances for an unresolved multiple-unit offer', () => {
    const result = sanitizeListingFacts({ ...candidate, is_supported_listing: null, discovered_amenities: [] },
      'Apartment A: AC. Apartment B: washing machines.');
    expect(result?.discovered_amenities).toEqual([]);
  });

  test.each([
    'Villa for rent. AC: unavailable. Washing machine: none.',
    'Villa A for rent. Villa B has AC and washing machine.',
    'Villa for rent. AC not available in all rooms. Washing machine: optional.',
  ])('does not attribute negative or other-unit appliance claims from %s', source => {
    const result = sanitizeListingFacts({ ...candidate, discovered_amenities: ['air_conditioner', 'ac_all_rooms', 'washing_machine'] }, source)!;
    expect(result.discovered_amenities).toEqual([]);
  });

  test('keeps appliances when the negation is an unrelated restriction', () => {
    const result = sanitizeListingFacts({ ...candidate, discovered_amenities: [] },
      'Villa for rent. AC, washing machine, no pets.')!;
    expect(result.discovered_amenities).toEqual(['air_conditioner', 'washing_machine']);
  });

  test('distinguishes appliance polarity within an ad and abstains on contradictions', () => {
    const model = { ...candidate, discovered_amenities: ['air_conditioner', 'ac_all_rooms', 'washing_machine'] };
    expect(sanitizeListingFacts(model, 'Villa for rent. No AC, but a washing machine is included.')?.discovered_amenities)
      .toEqual(['washing_machine']);
    expect(sanitizeListingFacts(model, 'Villa for rent. AC: available. AC: not included.')?.discovered_amenities)
      .toEqual([]);
    expect(sanitizeListingFacts(model, 'Villa for rent. No AC, washing machine included.')?.discovered_amenities)
      .toEqual(['washing_machine']);
    expect(sanitizeListingFacts(model, 'Villa for rent. No AC, washing machine available but not included.')?.discovered_amenities)
      .toEqual([]);
  });

  test.each([
    'Villa for rent. Unit B has AC.',
    'Villa for rent. Agency office:\nAC, washing machine.',
  ])('does not assign unrelated section appliances to the property: %s', source => {
    expect(sanitizeListingFacts({ ...candidate, discovered_amenities: [] }, source)?.discovered_amenities).toEqual([]);
  });

  test.each([
    'Villa for rent. Our office is 1.5 km from Phsar Leu.',
    'Villa for rent. Agency office:\n1.5 km from Phsar Leu.',
    'Villa for rent. 1–2 km from Phsar Leu.',
    'Villa for rent. 1 km to 2 km from Phsar Leu.',
    'Villa for rent. 1.5 km from Phsar Leu and 2 km from Phsar Leu.',
    'Villa for rent. Between 1 and 2 km from Phsar Leu.',
  ])('does not append an unsupported exact property distance from %s', source => {
    const result = sanitizeListingFacts(candidate, source)!;
    expect(result.landmarks).toEqual([]);
    expect(result.description_en).not.toMatch(/km from Phsar Leu/);
  });

  test.each([
    'Villa for rent. Approx. 1.5 km from Phsar Leu.',
    'Villa for rent. Approximately 1.5 km from Phsar Leu.',
    'Villa for rent. ចម្ងាយប្រហែល ១.៥ គីឡូម៉ែត្រ ពីផ្សារលើ។',
  ])('recovers an approximate market distance without asserting exact precision: %s', source => {
    const result = sanitizeListingFacts({ ...candidate, description_en: '' }, source)!;
    expect(result.description_en).toBe('About 1.5 km from Phsar Leu Market.');
    expect(result.landmarks).toEqual(['Phsar Leu Market']);
  });

  test('removes structured market references sourced only from an agency office', () => {
    const result = sanitizeListingFacts({ ...candidate, landmarks: ['Phsar Leu Market'] },
      'Villa for rent. Agency office:\n1.5 km from Phsar Leu.')!;
    expect(result.landmarks).toEqual([]);
  });

  test('does not duplicate a marketing landmark under its canonical name', () => {
    const result = sanitizeListingFacts({ ...candidate, marketing_landmarks: ['Phsar Leu'] },
      'Villa for rent. 1.5 km from Phsar Leu.')!;
    expect(result.landmarks).toEqual([]);
    expect(result.marketing_landmarks).toEqual(['Phsar Leu']);
  });

  test('does not duplicate an already extracted physical market alias', () => {
    const result = sanitizeListingFacts({ ...candidate, landmarks: ['Phsar Leu'] },
      'Villa for rent. 1.5 km from Phsar Leu.')!;
    expect(result.landmarks).toHaveLength(1);
    expect(result.description_en).toContain('1.5 km from Phsar Leu Market');
  });

  test('does not treat neighboring land or an individual floor as total property area', () => {
    const result = sanitizeListingFacts(candidate,
      'Villa for rent. Neighboring plot area: 1266 m². Ground floor area: 234 m².')!;
    expect(result.description_en).not.toMatch(/1266|234/);
  });

  test.each([
    "Villa for rent. Neighbor's plot area: 1266 m².",
    'Villa for rent. Building area: 234 sqm to 250 sqm.',
    'Villa for rent. Plot area: approx. 1266 m².',
    'Villa for rent. Living area: 234 m².',
    'Villa for rent. Between 234 and 250 sqm plot.',
    'Villa for rent. Between 1 200 and 1 500 sqm plot.',
  ])('does not invent a total property area from %s', source => {
    expect(sanitizeListingFacts(candidate, source)?.description_en).not.toMatch(/(?:Plot|Building) area:/);
  });

  test('reconciles contradictory approximate area and market distances without dropping adjacent facts', () => {
    const result = sanitizeListingFacts({ ...candidate,
      description_en: 'Plot area: about 234 m², private balcony. 2 km from Phsar Leu.' },
    'Villa for rent. Plot area: 1266 m². 1.5 km from Phsar Leu. Private balcony.')!;
    expect(result.description_en).not.toContain('234');
    expect(result.description_en).not.toContain('2 km from Phsar Leu');
    expect(result.description_en).toContain('Plot area: 1266 m²');
    expect(result.description_en).toContain('1.5 km from Phsar Leu Market');
    expect(result.description_en.toLowerCase()).toContain('private balcony');
  });

  test('preserves qualified source measurements in generated prose', () => {
    const description = 'Plot area: approximately 1266 m². About 1.5 km from Phsar Leu.';
    const result = sanitizeListingFacts({ ...candidate, description_en: description }, description)!;
    expect(result.description_en).toBe(description);
  });

  test.each([
    ['About 1.5 km from Phsar Leu.', 'Approximately 1500 m from Phsar Leu.'],
    ['Between 1 and 2 km from Phsar Leu.', '1–2 km from Phsar Leu.'],
    ['Between 1 200 and 1 500 sqm plot.', 'Plot area: 1200–1500 m².'],
  ])('keeps equivalent qualified measurements: %s', (source, description) => {
    const result = sanitizeListingFacts({ ...candidate, description_en: description }, `Villa for rent. ${source}`)!;
    expect(result.description_en).toBe(description);
  });

  test.each([
    ['Plot area: 1266 m². Private balcony.', 'A private balcony and a plot area of about 234 m².', '234', 'private balcony'],
    ['1.5 km from Phsar Leu. Private balcony.', 'About 2 km from Phsar Leu and includes a private balcony.', '2 km', 'private balcony'],
    ['Around 234 sqm villa. 1.5 km from Phsar Leu.', 'Around 234 sqm villa and 2 km from Phsar Leu.', '2 km', 'around 234 sqm villa'],
    ['About 1.5 km from Phsar Leu.', 'About 2 km from Phsar Leu.', '2 km', null],
    ['Agency office:\n1.5 km from Phsar Leu.', '1.5 km from Phsar Leu.', '1.5 km', null],
    ['Agency office:\n1.5 km from Phsar Leu.', 'The villa is 1.5 km from Phsar Leu near the agency office.', '1.5 km', null],
    ['Plot area: 1266 m².', 'Plot area: between 234 and 260 sqm.', '234', null],
    ['Plot area: 1266 m². Private balcony.', 'Plot area: about 234 m² with a private balcony.', '234', 'private balcony'],
    ['Between 1 and 2 km from Phsar Leu.', 'Between 1.5 and 2 km from Phsar Leu.', '1.5', null],
    ['1.5 km from Phsar Leu.', 'Between 4 and 3 km from Phsar Leu.', 'between 4', null],
  ])('reconciles scoped copy against the original: %s', (source, description, absent, retained) => {
    const result = sanitizeListingFacts({ ...candidate, description_en: description }, `Villa for rent. ${source}`)!;
    expect(result.description_en.toLowerCase()).not.toContain(absent);
    if (retained) expect(result.description_en.toLowerCase()).toContain(retained);
  });

  test('recovers explicit value-before-label areas', () => {
    const result = sanitizeListingFacts(candidate, 'Villa for rent. 1266 sqm plot, 234 sqm villa.')!;
    expect(result.description_en).toContain('Plot area: 1266 m²');
    expect(result.description_en).toContain('Building area: 234 m²');
  });

  test('removes contradictory generated area claims without losing unrelated details', () => {
    const result = sanitizeListingFacts({ ...candidate, description_en: 'Plot area: 234 m². Building area: 1266 m². Private balcony.' },
      'Villa for rent. Plot area: 1266 m². Villa area: 234 m². Private balcony.')!;
    expect(result.description_en).not.toContain('Plot area: 234');
    expect(result.description_en).not.toContain('Building area: 1266');
    expect(result.description_en).toContain('Plot area: 1266 m²');
    expect(result.description_en).toContain('Building area: 234 m²');
    expect(result.description_en).toContain('Private balcony');
  });

  test.each([
    'Villa for rent. 1.5 km from Phsar Leu.',
    'Villa for rent. ចម្ងាយ ១.៥ គីឡូម៉ែត្រ ពីផ្សារលើ.',
    'Villa for rent. Phsar Leu Market: 1.5 km.',
  ])('recovers the factual reference and retains its distance from %s', (source) => {
    const result = sanitizeListingFacts({ ...candidate, discovered_amenities: [] }, source)!;
    expect(result.landmarks).toContain('Phsar Leu Market');
    expect(result.description_en).toContain('1.5 km from Phsar Leu Market');
    expect(result).toMatchObject({ city: null, sangkat: null, explicit_location: null, maps_urls: [] });
  });

  test('does not promote marketing references or unrelated landmark mentions', () => {
    const source = 'Villa for rent. 1.5 km from Pub Street. Phsar Leu agency office.';
    const result = sanitizeListingFacts({ ...candidate, marketing_landmarks: ['1.5 km from Pub Street'] }, source)!;
    expect(result.landmarks).toEqual([]);
    expect(result.marketing_landmarks).toEqual(['1.5 km from Pub Street']);
  });

  test.each([
    'Villa for rent. Land size: 1,266 m². Villa area: 234 m2.',
    'Villa for rent. Plot area: 1266 sqm. Building area: 234 sq m.',
    'Villa for rent. Площадь участка: 1 266 м². Площадь виллы: 234 м².',
  ])('preserves distinct explicitly labelled areas from %s', (source) => {
    const result = sanitizeListingFacts({ ...candidate, discovered_amenities: [] }, source)!;
    expect(result.description_en).toContain('Plot area: 1266 m²');
    expect(result.description_en).toContain('Building area: 234 m²');
  });

  test('does not append ambiguous or conflicting areas or duplicate an already stated area', () => {
    const source = 'Villa for rent. Land size: 1266 m². Land size: 1200 m². Building area: 234 sqm. 500 m² nearby.';
    const result = sanitizeListingFacts({ ...candidate, description_en: 'Building area: 234 m².' }, source)!;
    expect(result.description_en).toBe('Building area: 234 m².');
  });

  test('keeps generic AC, but removes invented Wi-Fi, vehicle parking categories and all-room AC', () => {
    const source = 'Apartment $220/month. Internet connection: Included. Parking. 3 bedrooms with A/C. 6 months contract, 1 month deposit.';
    expect(validateCanonicalListingBatch({ items: [{ id: 'ad', result: candidate }] }, new Map([['ad', source]]))).toBe(true);
    const result = sanitizeListingFacts(candidate, source)!;
    expect(result.discovered_amenities).toEqual(['air_conditioner']);
    expect(result.deposit_amount).toBeNull();
    expect(result.deposit_months).toBe(1);
  });

  test('preserves specifically described amenities and explicit cash deposit', () => {
    const source = '2 bedroom apartment $450 per month. Free WiFi, car parking and motorbike parking. AC in every room. Deposit: USD 300.';
    const result = sanitizeListingFacts(candidate, source)!;
    expect(result.discovered_amenities).toEqual(['free_wifi', 'car_parking', 'motorbike_parking', 'ac_all_rooms']);
    expect(result.deposit_amount).toBe(300);
  });

  test('does not convert rent or one month of deposit into an unstated deposit amount', () => {
    const source = 'Rent: $220/month; deposit 1 month. Minimum contract 6 months.';
    expect(sanitizeListingFacts(candidate, source)?.deposit_amount).toBeNull();
    expect(sanitizeListingFacts(candidate, 'Rent $450 deposit 1 month')?.deposit_amount).toBeNull();
    const cashSource = 'Apartment for rent. Security deposit $250. Rental price $220/month.';
    expect(sanitizeListingFacts({ ...candidate, deposit_amount: 250 }, cashSource)?.deposit_amount).toBe(250);
    expect(sanitizeListingFacts(candidate, 'USD 300 deposit for this apartment')?.deposit_amount).toBe(300);
  });

  test('an ambiguous heat and cool water phrase does not establish a heater in the chip or description', () => {
    const source = 'Studio $220/month. Heat & Cool Water. A/C and refrigerator.';
    const model = { ...candidate, description_en: 'Studio with hot water heater, A/C and refrigerator.',
      discovered_amenities: ['hot_water_heater', 'air_conditioner', 'refrigerator'] };
    const result = sanitizeListingFacts(model, source)!;
    expect(result.discovered_amenities).toEqual(['air_conditioner', 'refrigerator']);
    expect(result.description_en.toLowerCase()).not.toContain('heater');
    expect(result.description_en).toContain('refrigerator');
    const confirmed = sanitizeListingFacts(model, '3 bathrooms with hot water. Studio $220/month.')!;
    expect(confirmed.discovered_amenities).toContain('hot_water_heater');
    expect(confirmed.description_en).toContain('hot water heater');
  });

  test('fully furnished does not establish a refrigerator or washing machine', () => {
    const alleged = { ...candidate, discovered_amenities: ['refrigerator', 'washing_machine', 'balcony'] };
    const source = 'Villa: 2 bedrooms, 3 bathrooms. Fully furnished. Balcony, parking. Rent $350/month.';
    expect(sanitizeListingFacts(alleged, source)?.discovered_amenities).toEqual(['balcony']);
    const explicit = `${source} Includes a fridge and washing machine.`;
    expect(sanitizeListingFacts(alleged, explicit)?.discovered_amenities).toEqual(['refrigerator', 'washing_machine', 'balcony']);
    const khmer = `${source} ទូទឹកកក និង ម៉ាស៊ីនបោកខោអាវ`;
    expect(sanitizeListingFacts(alleged, khmer)?.discovered_amenities).toEqual(['refrigerator', 'washing_machine', 'balcony']);
  });

  test('a generic kitchen does not establish a western kitchen', () => {
    const alleged = { ...candidate, discovered_amenities: ['western_kitchen'] };
    expect(sanitizeListingFacts(alleged, 'Villa with kitchen and private balcony.')?.discovered_amenities).toEqual([]);
    expect(sanitizeListingFacts(alleged, 'Villa with Western-style kitchen.')?.discovered_amenities).toEqual(['western_kitchen']);
  });
});
