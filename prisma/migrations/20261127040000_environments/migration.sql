-- CreateTable
CREATE TABLE "Environment" (
    "id" UUID NOT NULL,
    "workspaceId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Environment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EnvironmentVariable" (
    "id" UUID NOT NULL,
    "environmentId" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "value" TEXT NOT NULL DEFAULT '',
    "isSecret" BOOLEAN NOT NULL DEFAULT false,
    "secretEnvelope" JSONB,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EnvironmentVariable_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Environment_workspaceId_idx" ON "Environment"("workspaceId");

-- CreateIndex
CREATE UNIQUE INDEX "EnvironmentVariable_environmentId_key_key" ON "EnvironmentVariable"("environmentId", "key");

-- AddForeignKey
ALTER TABLE "Environment" ADD CONSTRAINT "Environment_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EnvironmentVariable" ADD CONSTRAINT "EnvironmentVariable_environmentId_fkey" FOREIGN KEY ("environmentId") REFERENCES "Environment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Hand-written: rules the database enforces itself, whatever the application does.

-- Environment names are unique per workspace, ignoring case.
CREATE UNIQUE INDEX "Environment_workspaceId_lower_name_key" ON "Environment"("workspaceId", lower("name"));
ALTER TABLE "Environment" ADD CONSTRAINT "Environment_name_length_check" CHECK (length(btrim("name")) BETWEEN 1 AND 120);

-- A variable name: letters, digits, underscore, dot and dash, starting with a letter or underscore.
ALTER TABLE "EnvironmentVariable" ADD CONSTRAINT "EnvironmentVariable_key_check" CHECK ("key" ~ '^[A-Za-z_][A-Za-z0-9_.-]{0,99}$');
ALTER TABLE "EnvironmentVariable" ADD CONSTRAINT "EnvironmentVariable_value_length_check" CHECK (length("value") <= 4096);
-- A secret variable has no readable value and has an envelope; a plain variable has no envelope.
-- So a secret can never be stored as plain text by mistake.
ALTER TABLE "EnvironmentVariable" ADD CONSTRAINT "EnvironmentVariable_secret_shape_check" CHECK (
  ("isSecret" = true AND "value" = '' AND "secretEnvelope" IS NOT NULL)
  OR
  ("isSecret" = false AND "secretEnvelope" IS NULL)
);

-- Hand-written: deny direct access through Supabase's public REST API (see the init migration).
ALTER TABLE "Environment" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "EnvironmentVariable" ENABLE ROW LEVEL SECURITY;
