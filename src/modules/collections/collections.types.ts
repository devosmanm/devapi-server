export type HttpMethodName = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS';

export type RequestSummaryDto = {
  id: string;
  name: string;
  method: HttpMethodName;
  sortOrder: number;
};

export type FolderNodeDto = {
  id: string;
  name: string;
  sortOrder: number;
  folders: FolderNodeDto[];
  requests: RequestSummaryDto[];
};

export type CollectionNodeDto = {
  id: string;
  name: string;
  description: string | null;
  sortOrder: number;
  folders: FolderNodeDto[];
  requests: RequestSummaryDto[];
};

export type CollectionDto = Omit<CollectionNodeDto, 'folders' | 'requests'> & {
  createdAt: string;
  updatedAt: string;
};

export type FolderDto = {
  id: string;
  collectionId: string;
  parentFolderId: string | null;
  name: string;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
};
