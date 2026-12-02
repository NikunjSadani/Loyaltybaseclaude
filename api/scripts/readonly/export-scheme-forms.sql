-- =====================================================================================
-- export-scheme-forms.sql  —  READ-ONLY.  One SELECT. Writes nothing.
-- =====================================================================================
-- Exports every NON-DELETED scheme of EVERY tenant with its status and its CURRENT enrollment
-- form, as ONE JSON array — the input for api/scripts/readonly/check-scheme-forms.ts.
--
-- Where the current form lives: table "scheme_enrollment_forms" (1:1 with the scheme on
-- "schemeId"), columns "formSchema" (JSONB — the form definition) and "campaignType" (TEXT).
-- "version" there is the current version number. The append-only history is in
-- "scheme_enrollment_form_versions" — NOT used here (activation checks the current form only).
-- A scheme with no form row comes out with campaignType/formSchema = null.
--
-- GUARD: returns [] unless current_database() = 'gifsy_prod' (change it for staging).
--   Optional extra safety: run inside  BEGIN TRANSACTION READ ONLY; … ROLLBACK;
--
-- Run (psql; -At = unaligned, tuples only → the file is exactly the JSON array):
--   psql "<prod connection>" -At -f api/scripts/readonly/export-scheme-forms.sql -o scheme-forms.json
-- =====================================================================================
WITH expected AS (SELECT 'gifsy_prod'::text AS db)
SELECT COALESCE(
         json_agg(
           json_build_object(
             'id',           s."id",
             'clientId',     s."clientId",
             'code',         s."code",
             'name',         s."name",
             'status',       s."status",
             'campaignType', f."campaignType",
             'formSchema',   f."formSchema",
             'formVersion',  f."version"
           )
           ORDER BY s."clientId", s."code"
         ),
         '[]'::json
       ) AS schemes
FROM "schemes" s
LEFT JOIN "scheme_enrollment_forms" f ON f."schemeId" = s."id"
WHERE s."deletedAt" IS NULL
  AND current_database() = (SELECT db FROM expected);
