import { stringify } from 'yaml';
import type { Prisma } from '../../generated/prisma/client.js';
import {
  lockWorkspaceRow,
  prisma,
  TRANSACTION_OPTIONS,
  type Db,
} from '../../infrastructure/database/prisma.js';
import { AppError } from '../../shared/errors/app-error.js';
import { MAX_DOC_PROJECTS_PER_WORKSPACE, MAX_REVISIONS_PER_PROJECT } from '../../shared/limits.js';
import {
  countProjects,
  countRevisions,
  createProjectRow,
  createRevisionRow,
  deleteProjectRow,
  findProjectInWorkspace,
  findProjectSummaries,
  findRevision,
  latestVersion,
  lockProjectRow,
  touchProjectRow,
  updateProjectRow,
} from './documentation.repository.js';
import type {
  CheckDocumentInput,
  CreateProjectInput,
  CreateRevisionInput,
  ExportQuery,
  UpdateProjectInput,
} from './documentation.schema.js';
import type {
  ProjectDto,
  ProjectSummaryDto,
  RevisionDetailDto,
  RevisionSummaryDto,
} from './documentation.types.js';
import { analyzeOpenApiIsolated } from './openapi/analyze-isolated.js';
import { listEndpoints } from './openapi/endpoints.js';
import type { AnalysisReport } from './openapi/types.js';

const projectNotFound = () => new AppError(404, 'NOT_FOUND', 'Documentation project not found.');
const revisionNotFound = () => new AppError(404, 'NOT_FOUND', 'Revision not found.');

type RevisionRow = {
  id: string;
  version: number;
  openapiVersion: string;
  title: string;
  sourceFormat: 'JSON' | 'YAML';
  sizeBytes: number;
  createdAt: Date;
};

function toRevisionDto(row: RevisionRow): RevisionSummaryDto {
  return {
    id: row.id,
    version: row.version,
    openapiVersion: row.openapiVersion,
    title: row.title,
    sourceFormat: row.sourceFormat === 'JSON' ? 'json' : 'yaml',
    sizeBytes: row.sizeBytes,
    createdAt: row.createdAt.toISOString(),
  };
}

/** Reads and validates a document without saving anything: the "preview" step of an import. */
export async function checkDocument(input: CheckDocumentInput): Promise<AnalysisReport> {
  return (await analyzeOpenApiIsolated(input.content, input.format)).report;
}

/** The same analysis the preview used, now deciding what may be saved. Never trusts the client. */
async function acceptableDocument(input: {
  content: string;
  format?: 'json' | 'yaml' | undefined;
}) {
  const analysis = await analyzeOpenApiIsolated(input.content, input.format);
  if (!analysis.report.valid || analysis.document === null) {
    throw new AppError(
      422,
      'VALIDATION_ERROR',
      'The OpenAPI document is not valid, so nothing was saved.',
      analysis.report.errors.slice(0, 20).map((issue) => ({
        field: `content${issue.path}`,
        message: issue.message,
      })),
    );
  }
  return { ...analysis, document: analysis.document, report: analysis.report };
}

async function saveRevision(
  tx: Db,
  projectId: string,
  userId: string,
  accepted: Awaited<ReturnType<typeof acceptableDocument>>,
): Promise<RevisionSummaryDto> {
  const version = (await latestVersion(tx, projectId)) + 1;
  const row = await createRevisionRow(tx, {
    projectId,
    version,
    openapiVersion: accepted.report.openapiVersion ?? '3.1.0',
    title: accepted.report.title ?? '',
    sourceFormat: accepted.report.format === 'yaml' ? 'YAML' : 'JSON',
    sizeBytes: Math.max(1, accepted.sizeBytes),
    documentJson: accepted.document as Prisma.InputJsonObject,
    createdById: userId,
  });
  return toRevisionDto(row);
}

export async function listProjects(workspaceId: string): Promise<ProjectSummaryDto[]> {
  const rows = await findProjectSummaries(prisma, workspaceId);
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    description: row.description,
    revisionCount: row._count.revisions,
    latest: row.revisions[0] ? toRevisionDto(row.revisions[0]) : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }));
}

export async function getProject(workspaceId: string, projectId: string): Promise<ProjectDto> {
  const row = await findProjectInWorkspace(prisma, workspaceId, projectId);
  if (!row) throw projectNotFound();
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    revisions: row.revisions.map(toRevisionDto),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function createProject(
  workspaceId: string,
  userId: string,
  input: CreateProjectInput,
): Promise<ProjectDto> {
  // Validate first, outside the transaction: parsing a large document should not hold locks.
  const accepted =
    input.content !== undefined
      ? await acceptableDocument({ content: input.content, format: input.format })
      : null;

  const projectId = await prisma.$transaction(async (tx) => {
    // Lock the workspace so two simultaneous creates cannot both slip under the limit.
    await lockWorkspaceRow(tx, workspaceId);
    if ((await countProjects(tx, workspaceId)) >= MAX_DOC_PROJECTS_PER_WORKSPACE) {
      throw new AppError(
        422,
        'LIMIT_EXCEEDED',
        `A workspace can have at most ${MAX_DOC_PROJECTS_PER_WORKSPACE} documentation projects.`,
      );
    }
    const created = await createProjectRow(tx, {
      workspaceId,
      name: input.name,
      description: input.description ?? null,
    });
    if (accepted) await saveRevision(tx, created.id, userId, accepted);
    return created.id;
  }, TRANSACTION_OPTIONS);
  return getProject(workspaceId, projectId);
}

export async function updateProject(
  workspaceId: string,
  projectId: string,
  input: UpdateProjectInput,
): Promise<ProjectDto> {
  const existing = await findProjectInWorkspace(prisma, workspaceId, projectId);
  if (!existing) throw projectNotFound();
  await updateProjectRow(prisma, projectId, {
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.description !== undefined ? { description: input.description } : {}),
  });
  return getProject(workspaceId, projectId);
}

export async function deleteProject(workspaceId: string, projectId: string): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const existing = await findProjectInWorkspace(tx, workspaceId, projectId);
    if (!existing) throw projectNotFound();
    await deleteProjectRow(tx, projectId); // its revisions go with it
  }, TRANSACTION_OPTIONS);
}

export async function addRevision(
  workspaceId: string,
  userId: string,
  projectId: string,
  input: CreateRevisionInput,
): Promise<RevisionSummaryDto> {
  const accepted = await acceptableDocument(input);
  return prisma.$transaction(async (tx) => {
    // Checked inside the workspace, so another workspace's project is just "not found".
    if (!(await findProjectInWorkspace(tx, workspaceId, projectId))) throw projectNotFound();
    // One import at a time per project, so two tabs cannot take the same version number.
    await lockProjectRow(tx, projectId);
    if ((await countRevisions(tx, projectId)) >= MAX_REVISIONS_PER_PROJECT) {
      throw new AppError(
        422,
        'LIMIT_EXCEEDED',
        `A project can keep at most ${MAX_REVISIONS_PER_PROJECT} revisions.`,
      );
    }
    const revision = await saveRevision(tx, projectId, userId, accepted);
    await touchProjectRow(tx, projectId);
    return revision;
  }, TRANSACTION_OPTIONS);
}

export async function getRevisionDetail(
  workspaceId: string,
  projectId: string,
  version: number,
): Promise<RevisionDetailDto> {
  const row = await findRevision(prisma, workspaceId, projectId, version);
  if (!row) throw revisionNotFound();
  const { endpoints, truncated } = listEndpoints(row.documentJson);
  return { ...toRevisionDto(row), endpoints, endpointsTruncated: truncated };
}

const slug = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);

export type ExportFile = { filename: string; contentType: string; body: string };

/**
 * Serializes a stored revision as JSON or YAML. It is validated again first, and what is exported
 * is exactly what was stored: nothing from environments, requests, history or sessions is added.
 */
export async function exportRevision(
  workspaceId: string,
  projectId: string,
  query: ExportQuery,
): Promise<ExportFile> {
  const row = await findRevision(prisma, workspaceId, projectId, query.version);
  if (!row) throw query.version === undefined ? projectNotFound() : revisionNotFound();

  const recheck = await analyzeOpenApiIsolated(JSON.stringify(row.documentJson), 'json');
  if (!recheck.report.valid) {
    throw new AppError(
      422,
      'VALIDATION_ERROR',
      'This revision no longer passes validation, so it cannot be exported.',
    );
  }

  const base = `${slug(row.project.name) || 'openapi'}-v${row.version}`;
  return query.format === 'yaml'
    ? {
        filename: `${base}.yaml`,
        contentType: 'application/yaml; charset=utf-8',
        // lineWidth 0: no wrapping, so long descriptions are not reflowed.
        body: stringify(row.documentJson, { lineWidth: 0 }),
      }
    : {
        filename: `${base}.json`,
        contentType: 'application/json; charset=utf-8',
        body: `${JSON.stringify(row.documentJson, null, 2)}\n`,
      };
}
