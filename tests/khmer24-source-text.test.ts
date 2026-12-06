import { persistedSourceEvidence } from '../src/modules/parser/khmer24-source-text';

describe('persisted Khmer24 acquisition evidence', () => {
  const envelope = (listing: Record<string, unknown>) => ({ sourceType: 'KHMER24', sourceId: 'siem-reap', listing });
  const held = { body: null, useIndexedHash: false, uncertain: true };

  it.each([undefined, '', '   ', 123])('does not trust an acquisition label without a valid heading (%j)', sourceTitle => {
    expect(persistedSourceEvidence('KHMER24', envelope({ source_text_origin: 'khmer24_json_ld_product',
      source_title: sourceTitle, raw_text: 'Original body' }), 'Original body')).toEqual(held);
  });

  it('rejects an unknown acquisition label even when both body copies match', () => {
    expect(persistedSourceEvidence('KHMER24', envelope({ source_text_origin: 'unknown',
      source_title: 'Original heading', raw_text: 'Original body' }), 'Original body')).toEqual(held);
  });

  it('holds a historical matching body composed of enriched display fields', () => {
    const title = 'House for rent in Chreav';
    const description = '4 bedrooms, $900/month';
    const body = `${title}\n${description}`;
    expect(persistedSourceEvidence('KHMER24', envelope({ title, description,
      source_title: 'Original apartment heading', raw_text: body, is_real_estate: true }), body)).toEqual(held);
  });

  it.each([
    ['House for rent', 'House for rent\n4 bedrooms, $900/month'],
    ['Original heading', '4 bedrooms, $900/month'],
    ['Original heading', '  House for rent\r\n\n4 bedrooms, $900/month  '],
  ])('holds ambiguous historical display-derived bodies (%j, %j)', (sourceTitle, body) => {
    expect(persistedSourceEvidence('KHMER24', envelope({
      title: 'House for rent', description: '4 bedrooms, $900/month',
      source_title: sourceTitle, raw_text: body, is_real_estate: true,
    }), body)).toEqual(held);
  });

  it('retains the identical display body when a modern acquisition explicitly records it', () => {
    const body = '4 bedrooms, $900/month';
    expect(persistedSourceEvidence('KHMER24', envelope({
      title: 'House for rent', source_title: 'House for rent', description: body,
      raw_text: body, source_text_origin: 'khmer24_json_ld_product', is_real_estate: true,
    }), body)).toEqual({ body, useIndexedHash: true, uncertain: false });
  });

  it('does not mistake a raw-first pending retry marker for completed enrichment', () => {
    const body = 'Apartment for rent $500';
    expect(persistedSourceEvidence('KHMER24', envelope({
      title: body, source_title: body, raw_text: body,
      review_status: 'pending', review_reason: 'LLM extraction unavailable',
    }), body)).toEqual({ body, useIndexedHash: true, uncertain: false });
  });

  it.each([undefined, '', '  Original body  '])('retains genuinely acquired body states (%j)', rawText => {
    const evidence = persistedSourceEvidence('KHMER24', envelope({ source_text_origin: 'khmer24_dom_detail',
      source_title: 'Original heading', raw_text: rawText }), rawText ?? null);
    expect(evidence).toEqual({ body: rawText ?? null, useIndexedHash: Boolean(rawText?.trim()), uncertain: false });
  });
});
