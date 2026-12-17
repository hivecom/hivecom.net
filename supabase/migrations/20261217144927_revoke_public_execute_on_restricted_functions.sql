-- A new function grants EXECUTE to PUBLIC, and anon and authenticated both
-- inherit it. A REVOKE that names only those two roles leaves the PUBLIC grant
-- standing and changes nothing. The functions below were revoked that way, so
-- the roles those migrations meant to shut out could still call them.
--
-- Matched by name instead of signature so every overload is covered.

-- ============================================================
-- 1. Internal functions: triggers and service_role only
--    recompute_celebrity_badge was callable by anyone holding the anon key.
--    The trigger functions refuse a direct call anyway and are here so their
--    grants say what the earlier migrations meant.
-- ============================================================

DO $$
DECLARE
  fn regprocedure;
BEGIN
  FOR fn IN
    SELECT p.oid::regprocedure
    FROM pg_proc AS p
    WHERE p.pronamespace = 'public'::regnamespace
      AND p.proname IN (
        'recompute_celebrity_badge',
        'send_notification_push',
        'trigger_recompute_celebrity_badge_on_discussion',
        'trigger_recompute_celebrity_badge_on_reply'
      )
  LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon, authenticated', fn);
  END LOOP;
END;
$$;

-- ============================================================
-- 2. Admin RPCs: signed-in callers only
--    Each one checks has_permission itself, so anon was already turned away
--    inside the function. This closes the grant the earlier revokes aimed at.
-- ============================================================

DO $$
DECLARE
  fn regprocedure;
BEGIN
  FOR fn IN
    SELECT p.oid::regprocedure
    FROM pg_proc AS p
    WHERE p.pronamespace = 'public'::regnamespace
      AND p.proname IN (
        'get_admin_complaints_paginated',
        'get_admin_discussions_paginated',
        'get_admin_events_paginated',
        'get_admin_referendums_paginated',
        'get_admin_themes_paginated',
        'get_admin_user_countries',
        'get_admin_user_overview',
        'get_admin_users_paginated',
        'get_storage_bucket_metrics',
        'get_user_emails',
        'list_storage_objects'
      )
  LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon', fn);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated, service_role', fn);
  END LOOP;
END;
$$;
