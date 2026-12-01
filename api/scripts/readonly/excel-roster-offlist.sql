-- =====================================================================================
-- excel-roster-offlist.sql  —  READ-ONLY.  SELECT statements only. Writes nothing.
-- =====================================================================================
--
-- PURPOSE
--   Before the EXCEL-roster fix (feat/scheme-copy, 2026-12-01), a SELF/SALES caller could
--   POST `targetOutletRef` to an EXCEL-audience scheme and LAZY-CREATE a roster row for an
--   outlet that was NOT on the uploaded list (the audience editor saves EXCEL with
--   frozen:false, and the server only blocked lazy rows when `frozen` was true).
--   This lists every EXCEL-audience scheme that has such off-list roster rows, and the
--   enrollments / submissions captured through them.
--
-- GUARD — REQUIRED
--   All 3 queries carry an `expected` CTE naming the database ('gifsy_prod'). Query 1 always
--   answers, showing where you are and `guard_ok` (true only on the expected database);
--   queries 2 and 3 return rows ONLY when current_database() equals that name. Staging and
--   prod share a private-IP instance, so check query 1 says guard_ok = true before reading
--   anything else. To run on staging, change 'gifsy_prod' to 'gifsy_staging' in EACH query
--   (3 places: queries 1, 2 and 3).
--   Optional extra safety: run inside  BEGIN TRANSACTION READ ONLY; … ROLLBACK;
--
-- HOW A LAZY (OFF-LIST) ROW IS RECOGNISED — there is NO source/origin column on
-- scheme_outlets, so this uses the write-shape each code path has produced since the
-- feature shipped (29e44f03, 2026-07-26; verified in the source):
--   * Excel upload  (SchemeAdminService.uploadRoster)  → "outletRef" = the sheet's Outlet ID,
--     "prefillValues" ALWAYS written (a JSON object, or JSON `null`) → never SQL NULL.
--   * FILTER frozen snapshot (setAudience)            → "outletRef" = outlet CODE,
--     "prefillValues" SQL NULL.
--   * LAZY create (resolveRoster live-rule path)      → "outletRef" = the outlet's internal
--     cuid id = "matchedOutletId", "prefillValues" SQL NULL, "taggedSalesUserId" NULL.
--   So:  LAZY        = "prefillValues" IS NULL AND "outletRef" = "matchedOutletId"
--        NOT_UPLOADED = "prefillValues" IS NULL  (lazy + any snapshot rows left over from an
--                       earlier FILTER-frozen audience on the same scheme)
--   Limitation: if a scheme was FILTER-live (where lazy rows are legitimate) and was later
--   switched to EXCEL, its old lazy rows are counted too — they are still off the uploaded
--   list, but were not created through the hole. `scheme_updated_at` helps judge that.
--
-- OUTPUT (query 2): one row per affected EXCEL scheme
--   clientId, scheme code/name/status, lazy roster rows (all / not removed), other
--   not-uploaded rows, live enrollments + all submissions on lazy rows, first/last lazy row.
-- =====================================================================================

-- 1) Where am I?  guard_ok must be TRUE before you read queries 2 and 3.
WITH expected AS (SELECT 'gifsy_prod'::text AS db)
SELECT current_database() AS running_on,
       (SELECT db FROM expected) AS expected_db,
       current_database() = (SELECT db FROM expected) AS guard_ok,
       now() AS checked_at;

-- 2) Per EXCEL scheme: off-list (lazy) roster rows + what was captured through them.
WITH expected AS (SELECT 'gifsy_prod'::text AS db),
excel_schemes AS (
  SELECT s."id", s."clientId", s."code", s."name", s."status", s."deletedAt", s."updatedAt"
  FROM "schemes" s
  WHERE s."audienceConfig" ->> 'mode' = 'EXCEL'
    AND current_database() = (SELECT db FROM expected)
),
rows_classified AS (
  SELECT so."schemeId", so."id", so."deletedAt", so."createdAt",
         (so."prefillValues" IS NULL AND so."outletRef" = so."matchedOutletId") AS is_lazy,
         (so."prefillValues" IS NULL) AS not_uploaded
  FROM "scheme_outlets" so
  JOIN excel_schemes es ON es."id" = so."schemeId"
),
per_scheme AS (
  SELECT rc."schemeId",
         COUNT(*) FILTER (WHERE rc.is_lazy)                                   AS lazy_rows_total,
         COUNT(*) FILTER (WHERE rc.is_lazy AND rc."deletedAt" IS NULL)        AS lazy_rows_not_removed,
         COUNT(*) FILTER (WHERE rc.not_uploaded AND NOT rc.is_lazy)           AS other_not_uploaded_rows,
         MIN(rc."createdAt") FILTER (WHERE rc.is_lazy)                        AS first_lazy_row_at,
         MAX(rc."createdAt") FILTER (WHERE rc.is_lazy)                        AS last_lazy_row_at
  FROM rows_classified rc
  GROUP BY rc."schemeId"
),
lazy_capture AS (
  SELECT rc."schemeId",
         COUNT(DISTINCT e."id") FILTER (WHERE e."deletedAt" IS NULL)          AS live_enrollments_on_lazy_rows,
         COUNT(DISTINCT e."id")                                               AS all_enrollments_on_lazy_rows,
         COUNT(DISTINCT sub."id")                                             AS submissions_on_lazy_rows
  FROM rows_classified rc
  LEFT JOIN "scheme_enrollments" e  ON e."schemeOutletId" = rc."id"
  LEFT JOIN "scheme_submissions" sub ON sub."schemeOutletId" = rc."id"
  WHERE rc.is_lazy
  GROUP BY rc."schemeId"
)
SELECT es."clientId",
       es."code"   AS scheme_code,
       es."name"   AS scheme_name,
       es."status" AS scheme_status,
       (es."deletedAt" IS NOT NULL) AS scheme_deleted,
       es."updatedAt" AS scheme_updated_at,
       ps.lazy_rows_total,
       ps.lazy_rows_not_removed,
       ps.other_not_uploaded_rows,
       COALESCE(lc.live_enrollments_on_lazy_rows, 0) AS live_enrollments_on_lazy_rows,
       COALESCE(lc.all_enrollments_on_lazy_rows, 0)  AS all_enrollments_on_lazy_rows,
       COALESCE(lc.submissions_on_lazy_rows, 0)      AS submissions_on_lazy_rows,
       ps.first_lazy_row_at,
       ps.last_lazy_row_at
FROM excel_schemes es
JOIN per_scheme ps ON ps."schemeId" = es."id"
LEFT JOIN lazy_capture lc ON lc."schemeId" = es."id"
WHERE ps.lazy_rows_total > 0 OR ps.other_not_uploaded_rows > 0
ORDER BY es."clientId", lc.live_enrollments_on_lazy_rows DESC NULLS LAST, ps.lazy_rows_total DESC;

-- 3) (Optional drill-down) the individual lazy rows, for one scheme at a time if needed.
--    Shows the outlet code so the owner can check it against the uploaded sheet.
WITH expected AS (SELECT 'gifsy_prod'::text AS db)
SELECT s."clientId", s."code" AS scheme_code, so."id" AS scheme_outlet_id,
       o."outletCode", so."outletName", so."createdAt", so."deletedAt" AS row_removed_at,
       e."id" AS enrollment_id, e."status" AS enrollment_status, e."enrollmentMode",
       e."deletedAt" AS enrollment_deleted_at
FROM "scheme_outlets" so
JOIN "schemes" s ON s."id" = so."schemeId"
LEFT JOIN "outlets" o ON o."id" = so."matchedOutletId"
LEFT JOIN "scheme_enrollments" e ON e."schemeOutletId" = so."id"
WHERE s."audienceConfig" ->> 'mode' = 'EXCEL'
  AND so."prefillValues" IS NULL
  AND so."outletRef" = so."matchedOutletId"
  AND current_database() = (SELECT db FROM expected)
ORDER BY s."clientId", s."code", so."createdAt"
LIMIT 500;
