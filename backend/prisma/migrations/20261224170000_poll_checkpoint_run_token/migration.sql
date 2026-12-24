-- AlterTable: add fencing run_token to poll_checkpoints
ALTER TABLE "poll_checkpoints" ADD COLUMN "run_token" UUID;
