-- CreateEnum
CREATE TYPE "RunOutcome" AS ENUM ('RESPONSE', 'TRANSPORT_ERROR');

-- CreateTable
CREATE TABLE "RequestRun" (
    "id" UUID NOT NULL,
    "workspaceId" UUID NOT NULL,
    "createdById" UUID NOT NULL,
    "savedRequestId" UUID,
    "requestName" TEXT NOT NULL DEFAULT '',
    "method" "HttpMethod" NOT NULL,
    "url" TEXT NOT NULL,
    "outcome" "RunOutcome" NOT NULL,
    "statusCode" INTEGER,
    "durationMs" INTEGER NOT NULL,
    "responseBytes" INTEGER,
    "bodyTruncated" BOOLEAN NOT NULL DEFAULT false,
    "errorCode" TEXT,
    "redirectCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RequestRun_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "RequestRun_workspaceId_createdById_createdAt_id_idx" ON "RequestRun"("workspaceId", "createdById", "createdAt" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "RequestRun_savedRequestId_idx" ON "RequestRun"("savedRequestId");

-- CreateIndex
CREATE INDEX "RequestRun_createdById_idx" ON "RequestRun"("createdById");

-- AddForeignKey
ALTER TABLE "RequestRun" ADD CONSTRAINT "RequestRun_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RequestRun" ADD CONSTRAINT "RequestRun_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RequestRun" ADD CONSTRAINT "RequestRun_savedRequestId_fkey" FOREIGN KEY ("savedRequestId") REFERENCES "SavedRequest"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- Hand-written: rules the database enforces itself, whatever the application does.
ALTER TABLE "RequestRun" ADD CONSTRAINT "RequestRun_url_length_check" CHECK (length("url") <= 2048);
ALTER TABLE "RequestRun" ADD CONSTRAINT "RequestRun_name_length_check" CHECK (length("requestName") <= 120);
ALTER TABLE "RequestRun" ADD CONSTRAINT "RequestRun_status_range_check" CHECK ("statusCode" IS NULL OR ("statusCode" >= 100 AND "statusCode" <= 599));
ALTER TABLE "RequestRun" ADD CONSTRAINT "RequestRun_numbers_check" CHECK ("durationMs" >= 0 AND ("responseBytes" IS NULL OR "responseBytes" >= 0) AND "redirectCount" >= 0 AND "redirectCount" <= 20);
ALTER TABLE "RequestRun" ADD CONSTRAINT "RequestRun_error_code_check" CHECK ("errorCode" IS NULL OR "errorCode" ~ '^[A-Z][A-Z0-9_]{0,63}$');
-- A response has a status and no error code; a transport error has an error code and no status.
ALTER TABLE "RequestRun" ADD CONSTRAINT "RequestRun_outcome_shape_check" CHECK (
  ("outcome" = 'RESPONSE' AND "statusCode" IS NOT NULL AND "errorCode" IS NULL AND "responseBytes" IS NOT NULL)
  OR
  ("outcome" = 'TRANSPORT_ERROR' AND "statusCode" IS NULL AND "errorCode" IS NOT NULL AND "responseBytes" IS NULL AND "bodyTruncated" = false)
);

-- Hand-written: deny direct access through Supabase's public REST API (see the init migration).
ALTER TABLE "RequestRun" ENABLE ROW LEVEL SECURITY;
