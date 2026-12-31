-- The printer owner, written down (#129).
--
-- With co-admins, "the owner" was whichever admin had the oldest account. That
-- is a guess, and nothing stopped another admin from taking the role away from
-- them. Now it is a column on one row, and it moves only when the owner hands
-- it over (`transferOwnership` in src/lib/roles.ts).
--
-- Additive: the previous image never reads the column, and its inserts get the
-- default. The CHECK cannot trip it either, since it never changes a role.
ALTER TABLE "user" ADD COLUMN "isOwner" BOOLEAN NOT NULL DEFAULT false;

-- Whoever the app has been naming so far: the earliest admin.
UPDATE "user" SET "isOwner" = true
  WHERE "id" = (SELECT "id" FROM "user" WHERE "role" = 'admin' ORDER BY "createdAt", "id" LIMIT 1);

-- Prisma's schema cannot express either of these.
-- At most one owner.
CREATE UNIQUE INDEX "user_single_owner" ON "user" ("isOwner") WHERE "isOwner";
-- And always an admin: no code path, ours or a library's, can demote the owner
-- while they are the owner.
ALTER TABLE "user" ADD CONSTRAINT "user_owner_is_admin" CHECK (NOT "isOwner" OR "role" = 'admin');
