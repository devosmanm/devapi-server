-- CreateEnum
CREATE TYPE "AssertionType" AS ENUM ('STATUS', 'DURATION', 'BODY_CONTAINS', 'JSON_PATH', 'HEADER');

-- CreateEnum
CREATE TYPE "AssertionOperator" AS ENUM ('EQUALS', 'NOT_EQUALS', 'LESS_THAN', 'CONTAINS', 'NOT_CONTAINS', 'EXISTS', 'NOT_EXISTS');

-- CreateTable
CREATE TABLE "TestAssertion" (
    "id" UUID NOT NULL,
    "savedRequestId" UUID NOT NULL,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "type" "AssertionType" NOT NULL,
    "operator" "AssertionOperator" NOT NULL,
    "target" TEXT NOT NULL DEFAULT '',
    "expectedValue" JSONB,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TestAssertion_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "TestAssertion_savedRequestId_sortOrder_idx" ON "TestAssertion"("savedRequestId", "sortOrder");

-- AddForeignKey
ALTER TABLE "TestAssertion" ADD CONSTRAINT "TestAssertion_savedRequestId_fkey" FOREIGN KEY ("savedRequestId") REFERENCES "SavedRequest"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Hand-written: rules the database enforces itself, whatever the application does.
ALTER TABLE "TestAssertion" ADD CONSTRAINT "TestAssertion_target_length_check" CHECK (length("target") <= 200);
ALTER TABLE "TestAssertion" ADD CONSTRAINT "TestAssertion_order_check" CHECK ("sortOrder" >= 0);
-- An expected string is at most 1000 characters.
ALTER TABLE "TestAssertion" ADD CONSTRAINT "TestAssertion_expected_length_check" CHECK (
  "expectedValue" IS NULL OR jsonb_typeof("expectedValue") <> 'string' OR length("expectedValue" #>> '{}') <= 1000
);
-- Which operators and values each type allows (the allow-list: nothing outside it can be stored).
ALTER TABLE "TestAssertion" ADD CONSTRAINT "TestAssertion_allowed_shape_check" CHECK (
  ("type" = 'STATUS' AND "operator" IN ('EQUALS', 'NOT_EQUALS') AND "target" = ''
     AND jsonb_typeof("expectedValue") = 'number')
  OR
  ("type" = 'DURATION' AND "operator" = 'LESS_THAN' AND "target" = ''
     AND jsonb_typeof("expectedValue") = 'number')
  OR
  ("type" = 'BODY_CONTAINS' AND "operator" IN ('CONTAINS', 'NOT_CONTAINS') AND "target" = ''
     AND jsonb_typeof("expectedValue") = 'string')
  OR
  ("type" = 'JSON_PATH' AND length("target") >= 1
     AND (
       ("operator" IN ('EQUALS', 'NOT_EQUALS') AND jsonb_typeof("expectedValue") IN ('string', 'number', 'boolean', 'null'))
       OR ("operator" IN ('EXISTS', 'NOT_EXISTS') AND "expectedValue" IS NULL)
     ))
  OR
  ("type" = 'HEADER' AND length("target") >= 1
     AND (
       ("operator" IN ('EQUALS', 'CONTAINS') AND jsonb_typeof("expectedValue") = 'string')
       OR ("operator" IN ('EXISTS', 'NOT_EXISTS') AND "expectedValue" IS NULL)
     ))
);

-- Hand-written: deny direct access through Supabase's public REST API (see the init migration).
ALTER TABLE "TestAssertion" ENABLE ROW LEVEL SECURITY;
