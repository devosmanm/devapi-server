-- AlterTable
ALTER TABLE "Session" ADD COLUMN     "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;


-- Hand-written: the maximum URL length is now 8 KB (accepted decision, 2026-11-27).
ALTER TABLE "SavedRequest" DROP CONSTRAINT "SavedRequest_url_length_check";
ALTER TABLE "SavedRequest" ADD CONSTRAINT "SavedRequest_url_length_check" CHECK (length("urlTemplate") <= 8192);
