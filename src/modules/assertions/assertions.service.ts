import { Prisma } from '../../generated/prisma/client.js';
import { prisma, TRANSACTION_OPTIONS } from '../../infrastructure/database/prisma.js';
import { AppError } from '../../shared/errors/app-error.js';
import type { ExecutionResultDto, ExecutionService } from '../execution/index.js';
import type { AssertionInput, ReplaceAssertionsInput, RunTestInput } from './assertions.schema.js';
import type { AssertionDto, AssertionResult, Scalar, TestSummary } from './assertions.types.js';
import {
  createAssertionRows,
  deleteAssertionsOf,
  findAssertions,
  lockRequestRow,
  requestExistsInWorkspace,
  type NewAssertionRow,
} from './assertions.repository.js';
import { evaluateAssertions, summarize } from './evaluate.js';

const requestNotFound = () => new AppError(404, 'NOT_FOUND', 'Request not found.');

type Row = Awaited<ReturnType<typeof findAssertions>>[number];

const OPERATORS = {
  equals: 'EQUALS',
  notEquals: 'NOT_EQUALS',
  lessThan: 'LESS_THAN',
  contains: 'CONTAINS',
  notContains: 'NOT_CONTAINS',
  exists: 'EXISTS',
  notExists: 'NOT_EXISTS',
} as const;
const OPERATOR_NAMES = Object.fromEntries(
  Object.entries(OPERATORS).map(([name, value]) => [value, name]),
) as Record<(typeof OPERATORS)[keyof typeof OPERATORS], keyof typeof OPERATORS>;

function toRow(requestId: string, input: AssertionInput, sortOrder: number): NewAssertionRow {
  const base = { savedRequestId: requestId, sortOrder, enabled: input.enabled };
  const operator = OPERATORS[input.operator];
  switch (input.type) {
    case 'status':
      return { ...base, type: 'STATUS', operator, target: '', expectedValue: input.expected };
    case 'duration':
      return { ...base, type: 'DURATION', operator, target: '', expectedValue: input.expected };
    case 'bodyContains':
      return {
        ...base,
        type: 'BODY_CONTAINS',
        operator,
        target: '',
        expectedValue: input.expected,
      };
    case 'jsonPath':
      return {
        ...base,
        type: 'JSON_PATH',
        operator,
        target: input.path,
        expectedValue:
          input.expected === undefined
            ? Prisma.DbNull
            : input.expected === null
              ? Prisma.JsonNull
              : input.expected,
      };
    case 'header':
      return {
        ...base,
        type: 'HEADER',
        operator,
        target: input.name,
        expectedValue: input.expected === undefined ? Prisma.DbNull : input.expected,
      };
  }
}

function toDto(row: Row): AssertionDto {
  const operator = OPERATOR_NAMES[row.operator];
  const common = { id: row.id, enabled: row.enabled };
  switch (row.type) {
    case 'STATUS':
      return {
        ...common,
        type: 'status',
        operator: operator as 'equals' | 'notEquals',
        expected: row.expectedValue as number,
      };
    case 'DURATION':
      return {
        ...common,
        type: 'duration',
        operator: 'lessThan',
        expected: row.expectedValue as number,
      };
    case 'BODY_CONTAINS':
      return {
        ...common,
        type: 'bodyContains',
        operator: operator as 'contains' | 'notContains',
        expected: row.expectedValue as string,
      };
    case 'JSON_PATH':
      return operator === 'exists' || operator === 'notExists'
        ? { ...common, type: 'jsonPath', path: row.target, operator }
        : {
            ...common,
            type: 'jsonPath',
            path: row.target,
            operator: operator as 'equals' | 'notEquals',
            // A stored JSON null reads back as null, which is exactly the expected value.
            expected: (row.expectedValue ?? null) as Scalar,
          };
    case 'HEADER':
      return operator === 'exists' || operator === 'notExists'
        ? { ...common, type: 'header', name: row.target, operator }
        : {
            ...common,
            type: 'header',
            name: row.target,
            operator: operator as 'equals' | 'contains',
            expected: row.expectedValue as string,
          };
  }
}

export type TestRunDto = {
  execution: ExecutionResultDto;
  results: AssertionResult[];
  summary: TestSummary;
};

export function createAssertionsService(deps: { execution: ExecutionService }) {
  async function list(workspaceId: string, requestId: string): Promise<AssertionDto[]> {
    if (!(await requestExistsInWorkspace(prisma, workspaceId, requestId))) throw requestNotFound();
    return (await findAssertions(prisma, workspaceId, requestId)).map(toDto);
  }

  async function replace(
    workspaceId: string,
    requestId: string,
    input: ReplaceAssertionsInput,
  ): Promise<AssertionDto[]> {
    await prisma.$transaction(async (tx) => {
      if (!(await requestExistsInWorkspace(tx, workspaceId, requestId))) throw requestNotFound();
      // One save at a time per request, so two tabs cannot interleave their lists.
      await lockRequestRow(tx, requestId);
      await deleteAssertionsOf(tx, requestId);
      if (input.assertions.length > 0) {
        await createAssertionRows(
          tx,
          input.assertions.map((assertion, index) => toRow(requestId, assertion, index)),
        );
      }
    }, TRANSACTION_OPTIONS);
    return list(workspaceId, requestId);
  }

  /**
   * Sends the SAVED request through the same secured execution pipeline as any send (limits,
   * destination checks, secrets, history), then checks the response against its assertions.
   */
  async function runTest(args: {
    workspaceId: string;
    userId: string;
    requestId: string;
    input: RunTestInput;
    signal: AbortSignal;
  }): Promise<TestRunDto> {
    const assertions = await list(args.workspaceId, args.requestId);
    if (!assertions.some((assertion) => assertion.enabled)) {
      throw new AppError(422, 'VALIDATION_ERROR', 'Add at least one switched-on assertion first.');
    }
    const execution = await deps.execution.execute({
      userId: args.userId, // from the session, never from the request
      workspaceId: args.workspaceId,
      input: {
        requestId: args.requestId,
        ...(args.input.environmentId !== undefined
          ? { environmentId: args.input.environmentId }
          : {}),
      },
      signal: args.signal,
    });
    const results = evaluateAssertions(assertions, execution);
    return { execution, results, summary: summarize(results) };
  }

  return { list, replace, runTest };
}

export type AssertionsService = ReturnType<typeof createAssertionsService>;
