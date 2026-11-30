-- CreateEnum
CREATE TYPE "HttpMethod" AS ENUM ('GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS');

-- CreateTable
CREATE TABLE "Collection" (
    "id" UUID NOT NULL,
    "workspaceId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Collection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Folder" (
    "id" UUID NOT NULL,
    "collectionId" UUID NOT NULL,
    "parentFolderId" UUID,
    "name" TEXT NOT NULL,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Folder_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SavedRequest" (
    "id" UUID NOT NULL,
    "collectionId" UUID NOT NULL,
    "folderId" UUID,
    "name" TEXT NOT NULL,
    "method" "HttpMethod" NOT NULL DEFAULT 'GET',
    "urlTemplate" TEXT NOT NULL DEFAULT '',
    "description" TEXT,
    "configJson" JSONB NOT NULL DEFAULT '{}',
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SavedRequest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Collection_workspaceId_sortOrder_idx" ON "Collection"("workspaceId", "sortOrder");

-- CreateIndex
CREATE INDEX "Folder_collectionId_parentFolderId_idx" ON "Folder"("collectionId", "parentFolderId");

-- CreateIndex
CREATE INDEX "Folder_parentFolderId_idx" ON "Folder"("parentFolderId");

-- CreateIndex
CREATE INDEX "SavedRequest_collectionId_folderId_idx" ON "SavedRequest"("collectionId", "folderId");

-- CreateIndex
CREATE INDEX "SavedRequest_folderId_idx" ON "SavedRequest"("folderId");

-- AddForeignKey
ALTER TABLE "Collection" ADD CONSTRAINT "Collection_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Folder" ADD CONSTRAINT "Folder_collectionId_fkey" FOREIGN KEY ("collectionId") REFERENCES "Collection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Folder" ADD CONSTRAINT "Folder_parentFolderId_fkey" FOREIGN KEY ("parentFolderId") REFERENCES "Folder"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SavedRequest" ADD CONSTRAINT "SavedRequest_collectionId_fkey" FOREIGN KEY ("collectionId") REFERENCES "Collection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SavedRequest" ADD CONSTRAINT "SavedRequest_folderId_fkey" FOREIGN KEY ("folderId") REFERENCES "Folder"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Hand-written: database-level rules (not only service checks)
ALTER TABLE "Collection" ADD CONSTRAINT "Collection_name_check" CHECK (length(btrim("name")) BETWEEN 1 AND 120);
ALTER TABLE "Collection" ADD CONSTRAINT "Collection_sortOrder_check" CHECK ("sortOrder" >= 0);
ALTER TABLE "Folder" ADD CONSTRAINT "Folder_name_check" CHECK (length(btrim("name")) BETWEEN 1 AND 120);
ALTER TABLE "Folder" ADD CONSTRAINT "Folder_sortOrder_check" CHECK ("sortOrder" >= 0);
ALTER TABLE "Folder" ADD CONSTRAINT "Folder_not_own_parent_check" CHECK ("parentFolderId" IS NULL OR "parentFolderId" <> "id");
ALTER TABLE "SavedRequest" ADD CONSTRAINT "SavedRequest_name_check" CHECK (length(btrim("name")) BETWEEN 1 AND 120);
ALTER TABLE "SavedRequest" ADD CONSTRAINT "SavedRequest_url_length_check" CHECK (length("urlTemplate") <= 2048);
ALTER TABLE "SavedRequest" ADD CONSTRAINT "SavedRequest_sortOrder_check" CHECK ("sortOrder" >= 0);

-- Hand-written: deny direct access through Supabase's public REST API (see the init migration).
ALTER TABLE "Collection" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Folder" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "SavedRequest" ENABLE ROW LEVEL SECURITY;
