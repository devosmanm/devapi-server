import type { EndpointDto } from './openapi/endpoints.js';

export type RevisionSummaryDto = {
  id: string;
  version: number;
  openapiVersion: string;
  title: string;
  sourceFormat: 'json' | 'yaml';
  sizeBytes: number;
  createdAt: string;
};

export type ProjectSummaryDto = {
  id: string;
  name: string;
  description: string | null;
  revisionCount: number;
  latest: RevisionSummaryDto | null;
  createdAt: string;
  updatedAt: string;
};

/** A project with all its revisions (newest first). No document text: that is fetched per revision. */
export type ProjectDto = Omit<ProjectSummaryDto, 'latest' | 'revisionCount'> & {
  revisions: RevisionSummaryDto[];
};

export type RevisionDetailDto = RevisionSummaryDto & {
  endpoints: EndpointDto[];
  endpointsTruncated: boolean;
};
