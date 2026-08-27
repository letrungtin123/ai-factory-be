-- Title: Create AI Factory content generation schema
-- Purpose: Add projects, scenes, durable jobs, review history, private asset mapping, RLS, and storage bucket.
-- Affected schema: public, app_private, storage, auth
-- Affected tables: profiles, content_projects, content_scenes, assets, storyboard_reviews,
--                  app_private.asset_objects, app_private.generation_jobs,
--                  app_private.generation_attempts, storage.buckets
-- Risk level: High
-- Execution owner: User/manual only
-- Direct execution by Codex: Forbidden
-- Backup recommendation: Back up the AI Factory Postgres database and storage metadata before execution.
-- Notes: Run only against the isolated AI Factory Supabase instance. This file does not create an app user.

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE SCHEMA IF NOT EXISTS app_private;

REVOKE ALL ON SCHEMA app_private FROM PUBLIC, anon, authenticated;

CREATE TABLE public.profiles (
  id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  email text,
  display_name text NOT NULL DEFAULT 'User',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.content_projects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  title text,
  summary text,
  learning_objective text,
  lesson_content text NOT NULL CHECK (char_length(lesson_content) BETWEEN 20 AND 50000),
  aspect_ratio text NOT NULL CHECK (aspect_ratio IN ('16:9', '9:16')),
  status text NOT NULL DEFAULT 'planning' CHECK (status IN (
    'planning', 'storyboard_generating', 'ready_for_video', 'video_in_progress',
    'completed', 'failed'
  )),
  prompt_version text NOT NULL,
  main_character_asset_id uuid,
  error_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.content_scenes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES public.content_projects(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  scene_number smallint NOT NULL CHECK (scene_number BETWEEN 1 AND 6),
  title text NOT NULL,
  summary text NOT NULL,
  voiceover_text text NOT NULL,
  estimated_voiceover_seconds numeric(5,2) NOT NULL CHECK (
    estimated_voiceover_seconds > 0 AND estimated_voiceover_seconds <= 10
  ),
  timeline jsonb NOT NULL CHECK (jsonb_typeof(timeline) = 'array'),
  storyboard_prompt text NOT NULL,
  video_prompt text,
  status text NOT NULL DEFAULT 'storyboard_queued' CHECK (status IN (
    'storyboard_queued', 'storyboard_reviewing', 'storyboard_rejected',
    'ready_for_video', 'video_queued', 'tts_queued', 'postprocessing',
    'video_completed', 'failed'
  )),
  storyboard_locked boolean NOT NULL DEFAULT false,
  current_storyboard_asset_id uuid,
  current_raw_video_asset_id uuid,
  current_tts_asset_id uuid,
  current_final_video_asset_id uuid,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, scene_number)
);

CREATE TABLE public.assets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES public.content_projects(id) ON DELETE CASCADE,
  scene_id uuid REFERENCES public.content_scenes(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN (
    'main_character', 'storyboard', 'raw_video', 'voiceover_audio', 'final_video'
  )),
  version integer NOT NULL CHECK (version > 0),
  original_name text,
  mime_type text NOT NULL,
  byte_size bigint NOT NULL CHECK (byte_size > 0),
  width integer CHECK (width IS NULL OR width > 0),
  height integer CHECK (height IS NULL OR height > 0),
  duration_seconds numeric(8,3) CHECK (duration_seconds IS NULL OR duration_seconds > 0),
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.content_projects
  ADD CONSTRAINT content_projects_main_character_asset_fk
  FOREIGN KEY (main_character_asset_id) REFERENCES public.assets(id) ON DELETE SET NULL;

ALTER TABLE public.content_scenes
  ADD CONSTRAINT content_scenes_storyboard_asset_fk
    FOREIGN KEY (current_storyboard_asset_id) REFERENCES public.assets(id) ON DELETE SET NULL,
  ADD CONSTRAINT content_scenes_raw_video_asset_fk
    FOREIGN KEY (current_raw_video_asset_id) REFERENCES public.assets(id) ON DELETE SET NULL,
  ADD CONSTRAINT content_scenes_tts_asset_fk
    FOREIGN KEY (current_tts_asset_id) REFERENCES public.assets(id) ON DELETE SET NULL,
  ADD CONSTRAINT content_scenes_final_video_asset_fk
    FOREIGN KEY (current_final_video_asset_id) REFERENCES public.assets(id) ON DELETE SET NULL;

CREATE TABLE public.storyboard_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES public.content_projects(id) ON DELETE CASCADE,
  scene_id uuid NOT NULL REFERENCES public.content_scenes(id) ON DELETE CASCADE,
  asset_id uuid NOT NULL REFERENCES public.assets(id) ON DELETE CASCADE,
  content_matches boolean NOT NULL,
  character_matches boolean NOT NULL,
  panel_count smallint NOT NULL CHECK (panel_count BETWEEN 0 AND 30),
  passed boolean NOT NULL,
  issues jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(issues) = 'array'),
  regeneration_guidance text NOT NULL DEFAULT '',
  reviewer_model text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE app_private.asset_objects (
  asset_id uuid PRIMARY KEY REFERENCES public.assets(id) ON DELETE CASCADE,
  bucket_id text NOT NULL,
  object_path text NOT NULL UNIQUE,
  storage_provider text NOT NULL CHECK (storage_provider IN ('supabase')),
  provider_reference text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE app_private.generation_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES public.content_projects(id) ON DELETE CASCADE,
  scene_id uuid REFERENCES public.content_scenes(id) ON DELETE CASCADE,
  job_type text NOT NULL CHECK (job_type IN (
    'plan_project', 'generate_storyboard', 'review_storyboard',
    'generate_video', 'generate_tts', 'finalize_video'
  )),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN (
    'queued', 'running', 'completed', 'failed', 'cancelled'
  )),
  payload jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(payload) = 'object'),
  priority smallint NOT NULL DEFAULT 0,
  available_at timestamptz NOT NULL DEFAULT now(),
  attempts smallint NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts smallint NOT NULL DEFAULT 4 CHECK (max_attempts > 0),
  locked_by text,
  lease_expires_at timestamptz,
  idempotency_key text,
  error_code text,
  error_message text,
  started_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX generation_jobs_idempotency_uidx
  ON app_private.generation_jobs (user_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE TABLE app_private.generation_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id uuid NOT NULL REFERENCES app_private.generation_jobs(id) ON DELETE CASCADE,
  attempt_number smallint NOT NULL CHECK (attempt_number > 0),
  provider text NOT NULL,
  model text NOT NULL,
  prompt_version text NOT NULL,
  status text NOT NULL CHECK (status IN ('running', 'completed', 'failed')),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  UNIQUE (job_id, attempt_number)
);

CREATE INDEX content_projects_user_created_idx
  ON public.content_projects (user_id, created_at DESC);
CREATE INDEX content_scenes_project_number_idx
  ON public.content_scenes (project_id, scene_number);
CREATE INDEX assets_user_created_idx
  ON public.assets (user_id, created_at DESC, id DESC);
CREATE INDEX assets_project_kind_idx
  ON public.assets (project_id, kind, created_at DESC);
CREATE INDEX storyboard_reviews_scene_created_idx
  ON public.storyboard_reviews (scene_id, created_at DESC);
CREATE INDEX generation_jobs_claim_idx
  ON app_private.generation_jobs (priority DESC, created_at)
  WHERE status = 'queued';
CREATE INDEX generation_jobs_lease_idx
  ON app_private.generation_jobs (lease_expires_at)
  WHERE status = 'running';

CREATE OR REPLACE FUNCTION public.set_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$;

CREATE TRIGGER profiles_set_updated_at
  BEFORE UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
CREATE TRIGGER content_projects_set_updated_at
  BEFORE UPDATE ON public.content_projects
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
CREATE TRIGGER content_scenes_set_updated_at
  BEFORE UPDATE ON public.content_scenes
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
CREATE TRIGGER generation_jobs_set_updated_at
  BEFORE UPDATE ON app_private.generation_jobs
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  INSERT INTO public.profiles (id, email, display_name)
  VALUES (
    NEW.id,
    NEW.email,
    COALESCE(NULLIF(NEW.raw_user_meta_data ->> 'display_name', ''), split_part(NEW.email, '@', 1), 'User')
  )
  ON CONFLICT (id) DO NOTHING;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();

ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.content_projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.content_scenes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.assets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.storyboard_reviews ENABLE ROW LEVEL SECURITY;

CREATE POLICY profiles_select_own ON public.profiles
  FOR SELECT TO authenticated USING ((SELECT auth.uid()) = id);
CREATE POLICY profiles_update_own ON public.profiles
  FOR UPDATE TO authenticated USING ((SELECT auth.uid()) = id)
  WITH CHECK ((SELECT auth.uid()) = id);
CREATE POLICY projects_select_own ON public.content_projects
  FOR SELECT TO authenticated USING ((SELECT auth.uid()) = user_id);
CREATE POLICY scenes_select_own ON public.content_scenes
  FOR SELECT TO authenticated USING ((SELECT auth.uid()) = user_id);
CREATE POLICY assets_select_own ON public.assets
  FOR SELECT TO authenticated USING ((SELECT auth.uid()) = user_id);
CREATE POLICY storyboard_reviews_select_own ON public.storyboard_reviews
  FOR SELECT TO authenticated USING ((SELECT auth.uid()) = user_id);

REVOKE ALL ON public.profiles, public.content_projects, public.content_scenes,
  public.assets, public.storyboard_reviews FROM anon;
GRANT SELECT ON public.profiles, public.content_projects, public.content_scenes,
  public.assets, public.storyboard_reviews TO authenticated;
GRANT UPDATE (display_name) ON public.profiles TO authenticated;

REVOKE ALL ON ALL TABLES IN SCHEMA app_private FROM PUBLIC, anon, authenticated;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA app_private FROM PUBLIC, anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA app_private
  REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated;

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'ai-factory-assets',
  'ai-factory-assets',
  false,
  1073741824,
  ARRAY[
    'image/png', 'image/jpeg', 'image/webp',
    'audio/wav', 'audio/mpeg', 'audio/ogg',
    'video/mp4', 'video/webm'
  ]
)
ON CONFLICT (id) DO UPDATE
SET public = false,
    file_size_limit = EXCLUDED.file_size_limit,
    allowed_mime_types = EXCLUDED.allowed_mime_types;

COMMIT;

-- Verification queries (read-only; execute manually after the migration):
-- SELECT table_schema, table_name
-- FROM information_schema.tables
-- WHERE table_schema IN ('public', 'app_private')
--   AND table_name IN ('profiles', 'content_projects', 'content_scenes', 'assets',
--                      'storyboard_reviews', 'asset_objects', 'generation_jobs',
--                      'generation_attempts')
-- ORDER BY table_schema, table_name;
-- SELECT schemaname, tablename, policyname, roles, cmd
-- FROM pg_policies
-- WHERE schemaname = 'public'
-- ORDER BY tablename, policyname;
-- SELECT id, name, public, file_size_limit, allowed_mime_types
-- FROM storage.buckets WHERE id = 'ai-factory-assets';

-- Rollback SQL (destructive; review and execute manually only after backing up):
-- BEGIN;
-- DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
-- DROP FUNCTION IF EXISTS public.handle_new_user();
-- DELETE FROM storage.buckets WHERE id = 'ai-factory-assets';
-- DROP TABLE IF EXISTS public.storyboard_reviews CASCADE;
-- DROP TABLE IF EXISTS app_private.generation_attempts CASCADE;
-- DROP TABLE IF EXISTS app_private.generation_jobs CASCADE;
-- DROP TABLE IF EXISTS app_private.asset_objects CASCADE;
-- DROP TABLE IF EXISTS public.assets CASCADE;
-- DROP TABLE IF EXISTS public.content_scenes CASCADE;
-- DROP TABLE IF EXISTS public.content_projects CASCADE;
-- DROP TABLE IF EXISTS public.profiles CASCADE;
-- DROP FUNCTION IF EXISTS public.set_updated_at();
-- DROP SCHEMA IF EXISTS app_private;
-- COMMIT;
