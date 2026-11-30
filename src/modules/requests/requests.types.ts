import type { HttpMethodName } from '../collections/index.js';
import type { RequestConfig } from './request-config.schema.js';

/** Safe API shape for a saved request. */
export type RequestDto = {
  id: string;
  collectionId: string;
  folderId: string | null;
  name: string;
  method: HttpMethodName;
  urlTemplate: string;
  description: string | null;
  config: RequestConfig;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
};
