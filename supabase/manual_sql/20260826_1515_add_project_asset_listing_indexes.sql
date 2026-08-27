-- Title: Add scalable project and asset listing indexes
-- Purpose: Support server-side search, project-scoped asset browsing, and keyset pagination.
-- Execution: Manual only. Run against the isolated AI Factory Supabase instance.
-- Important: This version is intentionally compatible with Supabase Studio SQL Editor,
-- which wraps pasted scripts in a transaction. CREATE INDEX (without CONCURRENTLY) may
-- briefly lock writes while each index is built; this is appropriate for the isolated
-- local AI Factory database. Use a separately reviewed CONCURRENTLY migration for a
-- production database with live writes.
-- Direct execution by Codex: Forbidden.

CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX IF NOT EXISTS content_projects_search_trgm_idx
  ON public.content_projects
  USING gin (lower(coalesce(title, '') || ' ' || coalesce(summary, '')) gin_trgm_ops);

CREATE INDEX IF NOT EXISTS assets_search_name_trgm_idx
  ON public.assets
  USING gin (lower(coalesce(original_name, '')) gin_trgm_ops);

CREATE INDEX IF NOT EXISTS assets_user_project_created_idx
  ON public.assets (user_id, project_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS assets_user_project_kind_created_idx
  ON public.assets (user_id, project_id, kind, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS content_scenes_user_project_listing_idx
  ON public.content_scenes (user_id, project_id)
  INCLUDE (status, current_final_video_asset_id);

-- Verification queries (read-only; execute manually after the indexes finish):
-- SELECT indexname, indexdef
-- FROM pg_indexes
-- WHERE schemaname = 'public'
--   AND indexname IN (
--     'content_projects_search_trgm_idx',
--     'assets_search_name_trgm_idx',
--     'assets_user_project_created_idx',
--     'assets_user_project_kind_created_idx',
--     'content_scenes_user_project_listing_idx'
--   )
-- ORDER BY indexname;
--
-- EXPLAIN (ANALYZE, BUFFERS)
-- SELECT id, title, summary, status, aspect_ratio, main_character_asset_id, created_at, updated_at
-- FROM public.content_projects
-- WHERE user_id = '<user-uuid>'
--   AND lower(coalesce(title, '') || ' ' || coalesce(summary, ''))
--       LIKE '%' || lower('search text') || '%'
-- ORDER BY created_at DESC, id DESC
-- LIMIT 25;
--
-- EXPLAIN (ANALYZE, BUFFERS)
-- SELECT id, project_id, scene_id, kind, version, original_name, mime_type, byte_size,
--        width, height, duration_seconds, created_at
-- FROM public.assets
-- WHERE user_id = '<user-uuid>'
--   AND project_id = '<project-uuid>'
-- ORDER BY created_at DESC, id DESC
-- LIMIT 31;

-- Rollback SQL (manual only; review before executing):
-- DROP INDEX IF EXISTS public.content_projects_search_trgm_idx;
-- DROP INDEX IF EXISTS public.assets_search_name_trgm_idx;
-- DROP INDEX IF EXISTS public.assets_user_project_created_idx;
-- DROP INDEX IF EXISTS public.assets_user_project_kind_created_idx;
-- DROP INDEX IF EXISTS public.content_scenes_user_project_listing_idx;
-- Do not drop pg_trgm automatically; another feature may depend on the extension.
