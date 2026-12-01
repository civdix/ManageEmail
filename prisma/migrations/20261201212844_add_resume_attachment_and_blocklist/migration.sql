-- AlterTable
ALTER TABLE "campaigns" ADD COLUMN     "attachment_data" BYTEA,
ADD COLUMN     "attachment_mime" TEXT,
ADD COLUMN     "attachment_name" TEXT;

-- CreateTable
CREATE TABLE "blocked_contacts" (
    "id" SERIAL NOT NULL,
    "email" TEXT NOT NULL,
    "reason" TEXT NOT NULL DEFAULT '',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "blocked_contacts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "blocked_contacts_email_key" ON "blocked_contacts"("email");

-- CreateIndex
CREATE INDEX "blocked_contacts_email_idx" ON "blocked_contacts"("email");
