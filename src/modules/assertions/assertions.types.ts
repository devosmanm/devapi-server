/**
 * What an assertion is, as data. There is no field that could hold code: every assertion is one of
 * these five shapes with a fixed operator list.
 */
export type Scalar = string | number | boolean | null;

export type AssertionSpec =
  | { type: 'status'; operator: 'equals' | 'notEquals'; expected: number; enabled: boolean }
  | { type: 'duration'; operator: 'lessThan'; expected: number; enabled: boolean }
  | {
      type: 'bodyContains';
      operator: 'contains' | 'notContains';
      expected: string;
      enabled: boolean;
    }
  | {
      type: 'jsonPath';
      path: string;
      operator: 'equals' | 'notEquals';
      expected: Scalar;
      enabled: boolean;
    }
  | { type: 'jsonPath'; path: string; operator: 'exists' | 'notExists'; enabled: boolean }
  | {
      type: 'header';
      name: string;
      operator: 'equals' | 'contains';
      expected: string;
      enabled: boolean;
    }
  | { type: 'header'; name: string; operator: 'exists' | 'notExists'; enabled: boolean };

export type AssertionDto = AssertionSpec & { id: string };

export type AssertionResultStatus = 'passed' | 'failed' | 'skipped' | 'error';

/**
 * One result per assertion. `failed` means the response did not meet it; `error` means it could
 * not be checked (for example the body is not JSON); `skipped` means it is switched off.
 */
export type AssertionResult = {
  assertionId: string;
  status: AssertionResultStatus;
  message: string;
};

export type TestSummary = {
  total: number;
  passed: number;
  failed: number;
  errors: number;
  skipped: number;
};
