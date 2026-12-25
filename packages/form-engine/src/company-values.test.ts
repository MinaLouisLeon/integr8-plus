import { describe, expect, it } from 'vitest';
import { requiredSchemaVersion } from './definition.js';
import { evaluateForm } from './evaluate.js';
import type { Expression } from './expression.js';
import { compiled, field, fields } from './test-support/builders.js';
import { validateSubmission } from './validation.js';

const kmTimesRate: Expression = {
  kind: 'arithmetic',
  operator: 'multiply',
  left: { kind: 'answer', field: 'km' },
  right: { kind: 'company_value', name: 'km_rate' },
};

const form = compiled(
  fields(
    field('decimal', 'km', { decimalPlaces: 1 }),
    field('decimal', 'mileage', { decimalPlaces: 2, calculation: kmTimesRate }),
  ),
);

describe('a company value in a calculation (schema version 2)', () => {
  it('needs schema version 2', () => {
    expect(requiredSchemaVersion(form.definition)).toBe(2);
  });

  it('works out the amount from the rate the company keeps', () => {
    const evaluation = evaluateForm(form, { km: '40' }, { companyValues: { km_rate: '2.5' } });
    expect(evaluation.values.get('mileage')).toBe('100.00');
  });

  it('has no value while the company has not set the rate', () => {
    const evaluation = evaluateForm(form, { km: '40' }, { companyValues: {} });
    expect(evaluation.values.get('mileage')).toBeUndefined();
  });

  it('stores the amount worked out at the submit, and reads it back unchanged', () => {
    const check = validateSubmission(form, { km: '40' }, { companyValues: { km_rate: '2.5' } });
    expect(check.answers).toMatchObject({ km: '40', mileage: '100.00' });
    // Read back later, after the company changed its rate: still the stored amount.
    expect(evaluateForm(form, check.answers).values.get('mileage')).toBe('100.00');
  });

  it('still refuses an amount typed into the calculated question while filling', () => {
    const check = validateSubmission(
      form,
      { km: '40', mileage: '999' },
      { companyValues: { km_rate: '2.5' } },
    );
    expect(check.issues).toContainEqual(
      expect.objectContaining({ code: 'answer_to_calculated_field', field: 'mileage' }),
    );
  });
});
