-- Recurring events repeat on the wall clock of a named time zone. The site
-- used to expand a series in each viewer's local time and Google in UTC, so
-- viewers in different zones saw the same occurrence up to an hour apart and a
-- fork's UNTIL cap could drop the last occurrence for some of them.

-- ============================================================
-- 1. events.timezone
--    Existing rows get UTC, the zone Google has been expanding them in.
-- ============================================================

CREATE OR REPLACE FUNCTION public.is_valid_time_zone(p_name text)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path TO ''
AS $$
  SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_timezone_names WHERE name = p_name);
$$;

COMMENT ON FUNCTION public.is_valid_time_zone(text) IS
  'True for an IANA time zone name the server knows. Abbreviations and POSIX offsets are rejected.';

ALTER TABLE public.events
  ADD COLUMN IF NOT EXISTS timezone text NOT NULL DEFAULT 'UTC';

ALTER TABLE public.events
  DROP CONSTRAINT IF EXISTS events_timezone_valid;

ALTER TABLE public.events
  ADD CONSTRAINT events_timezone_valid CHECK (public.is_valid_time_zone(timezone));

COMMENT ON COLUMN public.events.timezone IS
  'IANA time zone a recurring series repeats in, so its occurrences keep their wall-clock time across DST. The site and Google Calendar both expand the recurrence in it.';

COMMENT ON COLUMN public.events.excluded_dates IS
  'Occurrence start times removed from a recurring series. Dates removed before series had a time zone were computed in the remover''s local time, so matching uses a tolerance window instead of exact equality.';

-- ============================================================
-- 2. fork_event
--    Same as before, with the new series keeping the edited time zone.
-- ============================================================

CREATE OR REPLACE FUNCTION public.fork_event(
  p_event_id  bigint,
  p_until     timestamptz,
  p_new_event jsonb
)
RETURNS bigint
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO ''
AS $$
DECLARE
  new_event public.events := jsonb_populate_record(NULL::public.events, p_new_event);
  new_id    bigint;
BEGIN
  -- An RRULE takes one UNTIL, so a series that already had an end date gets
  -- it replaced.
  UPDATE public.events
  SET recurrence_rule = regexp_replace(recurrence_rule, ';UNTIL=[^;]*', '', 'g')
    || ';UNTIL='
    || to_char(p_until AT TIME ZONE 'UTC', 'YYYYMMDD"T"HH24MISS"Z"')
  WHERE id = p_event_id
    AND recurrence_rule IS NOT NULL;

  -- RLS hides a row the caller can't update instead of raising.
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Event % is not a recurring event you can edit', p_event_id;
  END IF;

  -- Named columns only: ids, sync state and audit fields in the payload are
  -- ignored.
  INSERT INTO public.events (
    title,
    description,
    note,
    markdown,
    date,
    location,
    link,
    duration_minutes,
    games,
    is_official,
    recurrence_rule,
    recurrence_exception,
    excluded_dates,
    timezone,
    created_by,
    modified_by
  )
  VALUES (
    new_event.title,
    new_event.description,
    new_event.note,
    new_event.markdown,
    new_event.date,
    new_event.location,
    new_event.link,
    new_event.duration_minutes,
    new_event.games,
    COALESCE(new_event.is_official, false),
    new_event.recurrence_rule,
    COALESCE(new_event.recurrence_exception, false),
    COALESCE(new_event.excluded_dates, '{}'),
    COALESCE(new_event.timezone, 'UTC'),
    (SELECT auth.uid()),
    (SELECT auth.uid())
  )
  RETURNING id INTO new_id;

  RETURN new_id;
END;
$$;

-- ============================================================
-- 3. get_admin_events_paginated
--    The return type gains timezone, so it has to be dropped and recreated.
-- ============================================================

DROP FUNCTION IF EXISTS public.get_admin_events_paginated(text, text, text, integer, integer, boolean, boolean, bigint[]);

CREATE FUNCTION public.get_admin_events_paginated(
  p_search         text      DEFAULT '',
  p_sort_col       text      DEFAULT 'date',
  p_sort_dir       text      DEFAULT 'desc',
  p_limit          integer   DEFAULT 20,
  p_offset         integer   DEFAULT 0,
  p_is_official    boolean   DEFAULT NULL,
  p_hide_recurring boolean   DEFAULT FALSE,
  p_game_ids       bigint[]  DEFAULT NULL
)
RETURNS TABLE (
  id                              bigint,
  title                           text,
  description                     text,
  note                            text,
  markdown                        text,
  date                            timestamptz,
  location                        text,
  link                            text,
  duration_minutes                bigint,
  games                           bigint[],
  google_event_id                 text,
  google_last_synced_at           timestamptz,
  google_community_event_id       text,
  google_community_last_synced_at timestamptz,
  discord_event_id                text,
  discord_last_synced_at          timestamptz,
  created_at                      timestamptz,
  created_by                      uuid,
  modified_at                     timestamptz,
  modified_by                     uuid,
  is_official                     boolean,
  recurrence_rule                 text,
  recurrence_parent_id            bigint,
  recurrence_exception            boolean,
  excluded_dates                  timestamptz[],
  timezone                        text,
  total_count                     bigint
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  has_access boolean;
BEGIN
  has_access := public.has_permission('events.read'::public.app_permission);

  IF NOT has_access THEN
    RAISE EXCEPTION 'Insufficient permissions to view admin events overview';
  END IF;

  RETURN QUERY
  WITH base AS (
    SELECT
      e.id,
      e.title,
      e.description,
      e.note,
      e.markdown,
      e.date,
      e.location,
      e.link,
      e.duration_minutes,
      e.games,
      e.google_event_id,
      e.google_last_synced_at,
      e.google_community_event_id,
      e.google_community_last_synced_at,
      e.discord_event_id,
      e.discord_last_synced_at,
      e.created_at,
      e.created_by,
      e.modified_at,
      e.modified_by,
      e.is_official,
      e.recurrence_rule,
      e.recurrence_parent_id,
      e.recurrence_exception,
      e.excluded_dates,
      e.timezone
    FROM public.events AS e
    WHERE
      (
        p_search = ''
        OR e.title       ILIKE '%' || p_search || '%'
        OR e.description ILIKE '%' || p_search || '%'
        OR e.location    ILIKE '%' || p_search || '%'
      )
      AND (p_is_official IS NULL OR e.is_official = p_is_official)
      AND (NOT p_hide_recurring OR e.recurrence_rule IS NULL)
      AND (p_game_ids IS NULL OR e.games && p_game_ids)
  )
  SELECT
    b.id,
    b.title,
    b.description,
    b.note,
    b.markdown,
    b.date,
    b.location,
    b.link,
    b.duration_minutes,
    b.games,
    b.google_event_id,
    b.google_last_synced_at,
    b.google_community_event_id,
    b.google_community_last_synced_at,
    b.discord_event_id,
    b.discord_last_synced_at,
    b.created_at,
    b.created_by,
    b.modified_at,
    b.modified_by,
    b.is_official,
    b.recurrence_rule,
    b.recurrence_parent_id,
    b.recurrence_exception,
    b.excluded_dates,
    b.timezone,
    COUNT(*) OVER () AS total_count
  FROM base AS b
  ORDER BY
    CASE WHEN p_sort_dir = 'asc' THEN
      CASE p_sort_col
        WHEN 'date'       THEN b.date
        WHEN 'created_at' THEN b.created_at
        ELSE NULL::timestamptz
      END
    END ASC NULLS LAST,
    CASE WHEN p_sort_dir = 'asc' THEN
      CASE p_sort_col
        WHEN 'title'            THEN b.title
        WHEN 'location'         THEN b.location
        WHEN 'recurrence_rule'  THEN b.recurrence_rule
        ELSE NULL::text
      END
    END ASC NULLS LAST,
    CASE WHEN p_sort_dir = 'asc' THEN
      CASE p_sort_col
        WHEN 'is_official' THEN b.is_official::int
        ELSE NULL::int
      END
    END ASC NULLS LAST,
    CASE WHEN p_sort_dir = 'desc' THEN
      CASE p_sort_col
        WHEN 'date'       THEN b.date
        WHEN 'created_at' THEN b.created_at
        ELSE NULL::timestamptz
      END
    END DESC NULLS LAST,
    CASE WHEN p_sort_dir = 'desc' THEN
      CASE p_sort_col
        WHEN 'title'            THEN b.title
        WHEN 'location'         THEN b.location
        WHEN 'recurrence_rule'  THEN b.recurrence_rule
        ELSE NULL::text
      END
    END DESC NULLS LAST,
    CASE WHEN p_sort_dir = 'desc' THEN
      CASE p_sort_col
        WHEN 'is_official' THEN b.is_official::int
        ELSE NULL::int
      END
    END DESC NULLS LAST,
    b.created_at DESC
  LIMIT  p_limit
  OFFSET p_offset;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.get_admin_events_paginated(text, text, text, integer, integer, boolean, boolean, bigint[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_admin_events_paginated(text, text, text, integer, integer, boolean, boolean, bigint[]) TO authenticated, service_role;

-- ============================================================
-- 4. Google Calendar sync fires on a time zone change
--    Google expands the series in it. Discord isn't listed: it takes the
--    start instant only.
-- ============================================================

DROP TRIGGER IF EXISTS trigger_sync_google_calendar_update ON public.events;

CREATE TRIGGER trigger_sync_google_calendar_update
  AFTER UPDATE OF title, description, date, duration_minutes, location, note, link, is_official, recurrence_rule, excluded_dates, timezone
  ON public.events
  FOR EACH ROW
  EXECUTE FUNCTION public.trigger_sync_google_calendar_update();
