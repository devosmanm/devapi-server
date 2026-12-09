-- CreateTable
CREATE TABLE "ExecutionTrial" (
    "userId" UUID NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sendCount" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "ExecutionTrial_pkey" PRIMARY KEY ("userId"),
    CONSTRAINT "ExecutionTrial_sendCount_check" CHECK ("sendCount" >= 0)
);

-- CreateIndex
CREATE INDEX "ExecutionTrial_startedAt_idx" ON "ExecutionTrial"("startedAt");

-- AddForeignKey
ALTER TABLE "ExecutionTrial" ADD CONSTRAINT "ExecutionTrial_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- With row-level security on and no policies, Supabase's public (anon and authenticated) roles can
-- neither read nor change anything; the server's own role is not affected.
ALTER TABLE "ExecutionTrial" ENABLE ROW LEVEL SECURITY;
