-- CreateEnum
CREATE TYPE "SourceFormat" AS ENUM ('JSON', 'YAML');

-- CreateTable
CREATE TABLE "DocumentationProject" (
    "id" UUID NOT NULL,
    "workspaceId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DocumentationProject_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SpecRevision" (
    "id" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "openapiVersion" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "sourceFormat" "SourceFormat" NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "documentJson" JSONB NOT NULL,
    "createdById" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SpecRevision_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "DocumentationProject_workspaceId_idx" ON "DocumentationProject"("workspaceId");

-- CreateIndex
CREATE INDEX "SpecRevision_createdById_idx" ON "SpecRevision"("createdById");

-- CreateIndex
CREATE UNIQUE INDEX "SpecRevision_projectId_version_key" ON "SpecRevision"("projectId", "version");

-- AddForeignKey
ALTER TABLE "DocumentationProject" ADD CONSTRAINT "DocumentationProject_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SpecRevision" ADD CONSTRAINT "SpecRevision_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "DocumentationProject"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SpecRevision" ADD CONSTRAINT "SpecRevision_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Hand-written: rules the database enforces itself, whatever the application does.
ALTER TABLE "DocumentationProject" ADD CONSTRAINT "DocumentationProject_name_length_check" CHECK (length(btrim("name")) BETWEEN 1 AND 120);
ALTER TABLE "DocumentationProject" ADD CONSTRAINT "DocumentationProject_description_length_check" CHECK ("description" IS NULL OR length("description") <= 2000);
ALTER TABLE "SpecRevision" ADD CONSTRAINT "SpecRevision_version_check" CHECK ("version" >= 1);
ALTER TABLE "SpecRevision" ADD CONSTRAINT "SpecRevision_openapi_version_check" CHECK ("openapiVersion" ~ '^3\.1\.[0-9]+');
ALTER TABLE "SpecRevision" ADD CONSTRAINT "SpecRevision_title_length_check" CHECK (length("title") <= 500);
ALTER TABLE "SpecRevision" ADD CONSTRAINT "SpecRevision_size_check" CHECK ("sizeBytes" >= 1 AND "sizeBytes" <= 2097152);
-- The stored document is always a JSON object (never an array or a scalar).
ALTER TABLE "SpecRevision" ADD CONSTRAINT "SpecRevision_document_object_check" CHECK (jsonb_typeof("documentJson") = 'object');

-- Hand-written: deny direct access through Supabase's public REST API (see the init migration).
ALTER TABLE "DocumentationProject" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "SpecRevision" ENABLE ROW LEVEL SECURITY;
