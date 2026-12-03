-- A site stores a page's video beside its pictures (docs/plans/2026-12-03-site-video-files.md): `site_images` also
-- takes `video/mp4`, up to 4 MB, while a picture stays at most 2 MB. WIDENING ONLY: two check constraints of one table
-- are replaced by wider ones; no row, column or index is touched, and every stored row already meets the new checks.
-- Adding a check reads the table once to validate it (a few hundred small rows on production) under a short
-- exclusive lock of this table only.
-- Rollback: none needed. The wider checks are harmless to older application code, which never writes a video; to
-- narrow them again, every video row would first have to be deleted, which is a data decision of its own.

ALTER TABLE "public"."site_images" DROP CONSTRAINT "site_images_content_type_check";
ALTER TABLE "public"."site_images" ADD CONSTRAINT "site_images_content_type_check"
    CHECK ("content_type" IN ('image/png', 'image/jpeg', 'image/webp', 'image/x-icon', 'video/mp4'));

ALTER TABLE "public"."site_images" DROP CONSTRAINT "site_images_byte_size_check";
ALTER TABLE "public"."site_images" ADD CONSTRAINT "site_images_byte_size_check"
    CHECK (
        "byte_size" >= 1
        AND "byte_size" = octet_length("content")
        AND "byte_size" <= CASE WHEN "content_type" = 'video/mp4' THEN 4194304 ELSE 2097152 END
    );
