-- 008: template editing.
-- Run in Supabase → SQL Editor after 005–007. Idempotent: safe to run more than once.

-- ---------- updated_at ----------
ALTER TABLE public.templates ADD COLUMN IF NOT EXISTS updated_at timestamptz;
UPDATE public.templates SET updated_at = COALESCE(created_at, now()) WHERE updated_at IS NULL;
ALTER TABLE public.templates ALTER COLUMN updated_at SET DEFAULT now();
ALTER TABLE public.templates ALTER COLUMN updated_at SET NOT NULL;

-- Set on every UPDATE, whoever makes it (backend or REST API), so it can't be forgotten or forged.
CREATE OR REPLACE FUNCTION public.templates_touch_updated_at() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS templates_touch_updated_at ON public.templates;
CREATE TRIGGER templates_touch_updated_at BEFORE UPDATE ON public.templates
  FOR EACH ROW EXECUTE FUNCTION public.templates_touch_updated_at();

-- ---------- RLS ----------
-- templates_org (005) already limits every operation to the user's own org:
--   USING (org_id = current_org_id()) WITH CHECK (org_id = current_org_id())
-- so a user can't read or edit another org's template, or move one into another org.
-- These RESTRICTIVE policies add: starter templates ("tpl_" ids, seeded by the backend) are read-only for users,
-- and users can't create rows that pose as starter templates. The backend's service role bypasses RLS.
DROP POLICY IF EXISTS templates_builtin_no_update ON public.templates;
CREATE POLICY templates_builtin_no_update ON public.templates AS RESTRICTIVE FOR UPDATE TO authenticated
  USING (id NOT LIKE 'tpl\_%') WITH CHECK (id NOT LIKE 'tpl\_%');

DROP POLICY IF EXISTS templates_builtin_no_delete ON public.templates;
CREATE POLICY templates_builtin_no_delete ON public.templates AS RESTRICTIVE FOR DELETE TO authenticated
  USING (id NOT LIKE 'tpl\_%');

DROP POLICY IF EXISTS templates_builtin_no_insert ON public.templates;
CREATE POLICY templates_builtin_no_insert ON public.templates AS RESTRICTIVE FOR INSERT TO authenticated
  WITH CHECK (id NOT LIKE 'tpl\_%');

-- Check:
-- SELECT policyname, permissive, cmd FROM pg_policies WHERE tablename = 'templates' ORDER BY policyname;
