-- ============================================================
-- 015_seed_admin_rashmi.sql
-- Seeds Admin Rashmi (rashmi@niat.in) with full administrative permissions
-- ============================================================

DO $$
DECLARE
  rashmi_id uuid := '07ce3bce-4943-4a46-a263-a6e4090d36f4'::uuid;
BEGIN
  -- Insert into auth.users if not exists
  IF NOT EXISTS (SELECT 1 FROM auth.users WHERE LOWER(email) = 'rashmi@niat.in') THEN
    INSERT INTO auth.users (
      id, instance_id, aud, role, email, encrypted_password, email_confirmed_at, 
      raw_app_meta_data, raw_user_meta_data,
      confirmation_token, recovery_token, email_change_token_new,
      email_change_token_current, email_change, phone_change,
      phone_change_token, reauthentication_token,
      created_at, updated_at
    )
    VALUES (
      rashmi_id,
      '00000000-0000-0000-0000-000000000000',
      'authenticated',
      'authenticated',
      'rashmi@niat.in',
      crypt('rasmi123', gen_salt('bf')),
      now(),
      '{"provider":"email","providers":["email"]}'::jsonb,
      '{"full_name":"Rashmi","name":"Rashmi","post":"Success Coach","email":"rashmi@niat.in"}'::jsonb,
      '', '', '', '', '', '', '', '',
      now(), now()
    );

    INSERT INTO auth.identities (
      id, user_id, provider_id, identity_data, provider, last_sign_in_at, created_at, updated_at
    )
    VALUES (
      gen_random_uuid(),
      rashmi_id,
      rashmi_id::text,
      format('{"sub":"%s","email":"%s"}', rashmi_id::text, 'rashmi@niat.in')::jsonb,
      'email',
      now(), now(), now()
    );
  ELSE
    -- If already exists, ensure metadata and password match
    UPDATE auth.users
    SET 
      encrypted_password = crypt('rasmi123', gen_salt('bf')),
      raw_user_meta_data = raw_user_meta_data || '{"full_name":"Rashmi","name":"Rashmi","post":"Success Coach","email":"rashmi@niat.in"}'::jsonb,
      updated_at = now()
    WHERE LOWER(email) = 'rashmi@niat.in';
  END IF;

  -- Ensure profile in public.profiles exists with role = 'admin'
  INSERT INTO public.profiles (id, role, full_name, is_active, created_at, updated_at)
  VALUES (
    rashmi_id,
    'admin',
    'Rashmi',
    true,
    now(),
    now()
  )
  ON CONFLICT (id) DO UPDATE SET
    role = 'admin',
    full_name = 'Rashmi',
    is_active = true,
    updated_at = now();
END $$;
