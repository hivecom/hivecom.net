-- RSVP counts stay public. Who answered is for signed-in members.
--
-- 20260527130000 set out to make RSVPs non-public by revoking the reader RPCs
-- from anon, but PUBLIC kept EXECUTE on them and the table's own SELECT policy
-- named anon outright, so a signed-out caller could read every user id.

-- ============================================================
-- 1. Count RPCs
--    SECURITY DEFINER because the callers can no longer read event_rsvps, so
--    each repeats the events SELECT policy to keep counts for events a
--    signed-out visitor can't see from leaking.
-- ============================================================

CREATE FUNCTION public.get_event_rsvp_counts(p_event_ids bigint[])
  RETURNS TABLE (
    event_id  bigint,
    yes       bigint,
    tentative bigint,
    no        bigint,
    attendees bigint
  )
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path TO ''
AS $$
  SELECT
    e.id,
    count(*) FILTER (WHERE r.rsvp = 'yes'),
    count(*) FILTER (WHERE r.rsvp = 'tentative'),
    count(*) FILTER (WHERE r.rsvp = 'no'),
    -- A recurring event can hold a series row and an occurrence row for the
    -- same person, so the head count is by user.
    count(DISTINCT r.user_id) FILTER (WHERE r.rsvp = 'yes')
  FROM public.events AS e
  LEFT JOIN public.event_rsvps AS r ON r.event_id = e.id
  WHERE e.id = ANY (p_event_ids)
    AND (e.is_official OR (SELECT auth.uid()) IS NOT NULL)
  GROUP BY e.id;
$$;

COMMENT ON FUNCTION public.get_event_rsvp_counts(bigint[]) IS
  'RSVP rows per status for each event, plus attendees: distinct users who said yes. Events the caller cannot see are left out.';

CREATE FUNCTION public.get_event_going_count_for_occurrence(
  p_event_id        bigint,
  p_occurrence_date timestamptz DEFAULT NULL
)
  RETURNS bigint
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path TO ''
AS $$
  SELECT count(*)
  FROM public.events AS e
  CROSS JOIN LATERAL public.get_effective_rsvps_for_occurrence(e.id, p_occurrence_date) AS r
  WHERE e.id = p_event_id
    AND (e.is_official OR (SELECT auth.uid()) IS NOT NULL)
    AND r.rsvp = 'yes';
$$;

COMMENT ON FUNCTION public.get_event_going_count_for_occurrence(bigint, timestamptz) IS
  'How many people are going to one occurrence of a recurring event, counting series RSVPs unless an occurrence RSVP overrides them.';

REVOKE EXECUTE ON FUNCTION public.get_event_rsvp_counts(bigint[]) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.get_event_going_count_for_occurrence(bigint, timestamptz) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.get_event_rsvp_counts(bigint[]) TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_event_going_count_for_occurrence(bigint, timestamptz) TO anon, authenticated, service_role;

-- ============================================================
-- 2. Rows: signed-in only
-- ============================================================

DROP POLICY IF EXISTS "Everyone can SELECT events_rsvps" ON public.event_rsvps;

CREATE POLICY "Authenticated users can SELECT event_rsvps"
  ON public.event_rsvps
  FOR SELECT
  TO authenticated
  USING (true);

REVOKE SELECT ON public.event_rsvps FROM anon;

-- ============================================================
-- 3. Reader RPCs: signed-in only
--    Both return user ids. Matched by name so every overload is covered.
-- ============================================================

DO $$
DECLARE
  fn regprocedure;
BEGIN
  FOR fn IN
    SELECT p.oid::regprocedure
    FROM pg_proc AS p
    WHERE p.pronamespace = 'public'::regnamespace
      AND p.proname IN ('get_effective_rsvp', 'get_effective_rsvps_for_occurrence')
  LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon', fn);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated, service_role', fn);
  END LOOP;
END;
$$;
