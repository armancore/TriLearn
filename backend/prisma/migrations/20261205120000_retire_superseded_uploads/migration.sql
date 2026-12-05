-- Files that were replaced on their record before replacements retired the
-- previous file still carry the record's id, so anyone who can see the record
-- could still download them. Retire every attached file that is no longer the
-- one its record points at. A file is current when its stored URL is the
-- record's URL, or its name is the last path segment of that URL (as the
-- upload backfill reads it).
CREATE FUNCTION pg_temp.is_current_upload(file_name text, file_url text, record_url text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT record_url IS NOT NULL AND (
    file_url = record_url OR
    file_name = regexp_replace(split_part(split_part(record_url, '?', 1), '#', 1), '^.*/', '')
  )
$$;

UPDATE "UploadedFile" f SET "entityType" = 'RETIRED'
FROM "Assignment" a
WHERE f."entityType" = 'ASSIGNMENT' AND f."entityId" = a."id"
  AND NOT pg_temp.is_current_upload(f."fileName", f."fileUrl", a."questionPdfUrl");

UPDATE "UploadedFile" f SET "entityType" = 'RETIRED'
FROM "Task" t
WHERE f."entityType" = 'TASK' AND f."entityId" = t."id"
  AND NOT pg_temp.is_current_upload(f."fileName", f."fileUrl", t."questionPdfUrl");

UPDATE "UploadedFile" f SET "entityType" = 'RETIRED'
FROM "StudyMaterial" m
WHERE f."entityType" = 'STUDY_MATERIAL' AND f."entityId" = m."id"
  AND NOT pg_temp.is_current_upload(f."fileName", f."fileUrl", m."fileUrl");

UPDATE "UploadedFile" f SET "entityType" = 'RETIRED'
FROM "Submission" s
WHERE f."entityType" = 'SUBMISSION' AND f."entityId" = s."id"
  AND NOT pg_temp.is_current_upload(f."fileName", f."fileUrl", s."fileUrl");

UPDATE "UploadedFile" f SET "entityType" = 'RETIRED'
FROM "TaskSubmission" s
WHERE f."entityType" = 'TASK_SUBMISSION' AND f."entityId" = s."id"
  AND NOT pg_temp.is_current_upload(f."fileName", f."fileUrl", s."fileUrl");
