-- Title: Delete the first failed Content Transformation project
-- Purpose: Remove the exact failed project so it is no longer returned by the API.
-- Execution owner: User/manual only. Run against the isolated AI Factory Supabase instance.
-- Direct execution by Codex: Forbidden.
-- Risk level: Destructive. Review the preview result before executing the DELETE statement.
--
-- Confirmed target from a read-only lookup:
--   project_id = bceb70c6-551b-4e19-a0a6-c995ea9751bc
--   user_id    = b2f4f1c1-9510-4e65-a609-e15d6118a4b6
--   status     = failed
--
-- The DELETE is guarded by the exact project UUID, owner UUID, and failed status.
-- The database foreign keys cascade-delete its scenes, assets, storyboard reviews,
-- generation jobs, generation attempts, and private asset-object mappings.
-- This SQL does not delete physical files from Supabase Storage. Copy the object_path
-- values from the preview result and remove those private storage objects separately
-- through the Supabase Storage API/UI or the backend storage cleanup flow.

-- 1) PREVIEW: this must return the single target project before you continue.
SELECT
  id,
  user_id,
  title,
  status,
  created_at,
  updated_at,
  error_message
FROM public.content_projects
WHERE id = 'bceb70c6-551b-4e19-a0a6-c995ea9751bc'::uuid
  AND user_id = 'b2f4f1c1-9510-4e65-a609-e15d6118a4b6'::uuid
  AND status = 'failed';

-- 2) PREVIEW: save these object_path values if the physical private files should
--    also be removed after the database record is deleted.
SELECT
  asset.id AS asset_id,
  asset.kind,
  asset.original_name,
  object.bucket_id,
  object.object_path
FROM public.assets AS asset
JOIN app_private.asset_objects AS object ON object.asset_id = asset.id
WHERE asset.project_id = 'bceb70c6-551b-4e19-a0a6-c995ea9751bc'::uuid
  AND asset.user_id = 'b2f4f1c1-9510-4e65-a609-e15d6118a4b6'::uuid
ORDER BY asset.created_at, asset.id;

-- 3) DESTRUCTIVE: execute only after reviewing both preview result sets above.
--    If the target project no longer has status = 'failed', this deletes zero rows.
DELETE FROM public.content_projects
WHERE id = 'bceb70c6-551b-4e19-a0a6-c995ea9751bc'::uuid
  AND user_id = 'b2f4f1c1-9510-4e65-a609-e15d6118a4b6'::uuid
  AND status = 'failed'
RETURNING id, user_id, title, status, created_at;

-- 4) VERIFY: all API-visible project data and dependent database rows are gone.
SELECT count(*) AS remaining_project_rows
FROM public.content_projects
WHERE id = 'bceb70c6-551b-4e19-a0a6-c995ea9751bc'::uuid;

SELECT
  (SELECT count(*) FROM public.content_scenes
   WHERE project_id = 'bceb70c6-551b-4e19-a0a6-c995ea9751bc'::uuid) AS remaining_scene_rows,
  (SELECT count(*) FROM public.assets
   WHERE project_id = 'bceb70c6-551b-4e19-a0a6-c995ea9751bc'::uuid) AS remaining_asset_rows,
  (SELECT count(*) FROM public.storyboard_reviews
   WHERE project_id = 'bceb70c6-551b-4e19-a0a6-c995ea9751bc'::uuid) AS remaining_review_rows,
  (SELECT count(*) FROM app_private.generation_jobs
   WHERE project_id = 'bceb70c6-551b-4e19-a0a6-c995ea9751bc'::uuid) AS remaining_job_rows;

-- Expected verification result: every count is 0.
-- There is no automatic rollback after the DELETE is committed. To abort before
-- committing in a client-managed transaction, use ROLLBACK instead of COMMIT.
