-- Title: Seed the AI Factory superadmin account
-- Purpose: Create or reset one local password account for the BE-owned auth flow.
-- Execution owner: User/manual only
-- Direct execution by Codex: Forbidden
-- Prerequisite: Run 20260826_1246_create_content_pipeline.sql first.
-- Login username: superadmin
-- Login email alias: superadmin@ai-factory.local
-- Password: 12345678
-- Security note: Change this password immediately outside local development.

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto;

DO $$
DECLARE
  v_user_id uuid;
  v_instance_id uuid := '00000000-0000-0000-0000-000000000000';
  v_email text := 'superadmin@ai-factory.local';
  v_username text := 'superadmin';
  v_password text := '12345678';
BEGIN
  SELECT id
    INTO v_user_id
    FROM auth.users
   WHERE lower(email) = lower(v_email)
     AND deleted_at IS NULL
   LIMIT 1;

  IF v_user_id IS NULL THEN
    v_user_id := gen_random_uuid();

    INSERT INTO auth.users (
      id,
      instance_id,
      aud,
      role,
      email,
      encrypted_password,
      email_confirmed_at,
      confirmation_token,
      recovery_token,
      email_change_token_current,
      email_change_token_new,
      email_change,
      email_change_confirm_status,
      phone_change_token,
      phone_change,
      reauthentication_token,
      raw_app_meta_data,
      raw_user_meta_data,
      is_super_admin,
      created_at,
      updated_at,
      is_sso_user,
      is_anonymous
    )
    VALUES (
      v_user_id,
      v_instance_id,
      'authenticated',
      'authenticated',
      v_email,
      crypt(v_password, gen_salt('bf')),
      now(),
      '',
      '',
      '',
      '',
      '',
      0,
      '',
      '',
      '',
      jsonb_build_object('provider', 'email', 'providers', jsonb_build_array('email')),
      jsonb_build_object('username', v_username, 'display_name', v_username),
      false,
      now(),
      now(),
      false,
      false
    );
  ELSE
    UPDATE auth.users
       SET instance_id = v_instance_id,
           encrypted_password = crypt(v_password, gen_salt('bf')),
           email_confirmed_at = COALESCE(email_confirmed_at, now()),
           confirmation_token = '',
           recovery_token = '',
           email_change_token_current = '',
           email_change_token_new = '',
           email_change = '',
           email_change_confirm_status = 0,
           phone_change_token = '',
           phone_change = '',
           reauthentication_token = '',
           raw_app_meta_data = COALESCE(raw_app_meta_data, '{}'::jsonb)
             || jsonb_build_object('provider', 'email', 'providers', jsonb_build_array('email')),
           raw_user_meta_data = COALESCE(raw_user_meta_data, '{}'::jsonb)
             || jsonb_build_object('username', v_username, 'display_name', v_username),
           deleted_at = NULL,
           banned_until = NULL,
           updated_at = now()
     WHERE id = v_user_id;
  END IF;

  INSERT INTO auth.identities (
    provider_id,
    user_id,
    identity_data,
    provider,
    created_at,
    updated_at
  )
  VALUES (
    v_user_id::text,
    v_user_id,
    jsonb_build_object('sub', v_user_id::text, 'email', v_email),
    'email',
    now(),
    now()
  )
  ON CONFLICT (provider_id, provider) DO UPDATE
        SET identity_data = EXCLUDED.identity_data,
            updated_at = now();

  INSERT INTO public.profiles (id, email, display_name)
  VALUES (v_user_id, v_email, v_username)
  ON CONFLICT (id) DO UPDATE
        SET email = EXCLUDED.email,
            display_name = EXCLUDED.display_name,
            updated_at = now();
END;
$$;

COMMIT;
