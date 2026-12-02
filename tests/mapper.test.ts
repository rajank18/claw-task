import { describe, expect, it } from 'vitest';
import { mapSearchResponse, mapTrademark } from '../src/mapper.js';
import type { TmviewApiResponse } from '../src/types.js';
import nikeSample from './fixtures/tmview-nike-sample.json' with { type: 'json' };

const samplePayload = nikeSample as TmviewApiResponse;

const EXPECTED_RESULT_KEYS = [
  'name',
  'office',
  'status',
  'application_number',
  'nice_classes',
  'applicant',
  'application_date',
  'st13',
  'source_url',
];

describe('mapper', () => {
  it('maps the saved TMview sample to exact top-level and 9-field result shapes', () => {
    const fixedTimestamp = '2026-12-02T10:00:00.000Z';
    const mapped = mapSearchResponse({
      query: 'nike',
      requestedPage: 1,
      upstream: samplePayload,
      egressIp: '203.0.113.42',
      fetchedLiveAt: fixedTimestamp,
    });

    expect(Object.keys(mapped)).toEqual([
      'query',
      'page',
      'total_results',
      'count',
      'results',
      'egress_ip',
      'fetched_live_at',
    ]);
    expect(mapped.query).toBe('nike');
    expect(mapped.page).toBe(1);
    expect(mapped.total_results).toBe(15989);
    expect(mapped.count).toBe(30);
    expect(mapped.results).toHaveLength(30);
    expect(mapped.egress_ip).toBe('203.0.113.42');
    expect(mapped.fetched_live_at).toBe(fixedTimestamp);

    for (const item of mapped.results) {
      expect(Object.keys(item)).toEqual(EXPECTED_RESULT_KEYS);
    }

    expect(mapped.results[0]).toEqual({
      name: 'NIKE',
      office: 'CR',
      status: 'Registered',
      application_number: '2002-000163',
      nice_classes: [9],
      applicant: 'NIKE INNOVATE C.V.',
      application_date: '2002-01-10',
      st13: 'CR500002002000163',
      source_url: 'https://www.tmdn.org/tmdsview-cdc/trademark/data/CR500002002000163',
    });
  });

  it('defaults missing niceClass to [], joins multiple applicants with "; ", and excludes extra fields', () => {
    const brWithoutNice = samplePayload.tradeMarks.find((t) => t.ST13 === 'BR500000811058913')!;
    const mappedBr = mapTrademark(brWithoutNice);
    expect(mappedBr.nice_classes).toEqual([]);
    expect(Object.keys(mappedBr)).toEqual(EXPECTED_RESULT_KEYS);

    const esWithExtra = samplePayload.tradeMarks.find((t) => t.ST13 === 'ES500000001585812')!;
    const mappedEs = mapTrademark(esWithExtra);
    expect(Object.keys(mappedEs)).toEqual(EXPECTED_RESULT_KEYS);
    expect(mappedEs).not.toHaveProperty('representatives');
    expect(mappedEs).not.toHaveProperty('registration_number');
    expect(mappedEs).not.toHaveProperty('vienna_codes');
    expect(mappedEs).not.toHaveProperty('mark_image_url');
    expect(mappedEs).not.toHaveProperty('opposition_period');

    const multiApplicant = mapTrademark({
      ST13: 'TEST001',
      tmName: 'ACME',
      tmOffice: 'EU',
      tradeMarkStatus: 'Registered',
      applicationNumber: '12345',
      applicantName: ['Alpha Corp', 'Beta LLC'],
      applicationDate: '2024-05-09T12:00:00.000Z',
      tmOfficeURL: 'https://example.test/TEST001',
    });
    expect(multiApplicant.applicant).toBe('Alpha Corp; Beta LLC');
    expect(multiApplicant.application_date).toBe('2024-05-09');
    expect(multiApplicant.nice_classes).toEqual([]);
  });

  it('returns empty results with real total_results when requested page exceeds totalPages', () => {
    const mapped = mapSearchResponse({
      query: 'nike',
      requestedPage: 534,
      upstream: samplePayload,
      egressIp: '198.51.100.7',
      fetchedLiveAt: '2026-12-02T10:00:00.000Z',
    });

    expect(mapped.page).toBe(534);
    expect(mapped.total_results).toBe(15989);
    expect(mapped.count).toBe(0);
    expect(mapped.results).toEqual([]);
  });
});
