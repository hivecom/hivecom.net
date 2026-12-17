-- Forking a recurring event: an atomic RPC, plus event discussion slugs that
-- can no longer collide.

-- ============================================================
-- 1. Event discussion slugs
--    The slug was event-<title>-<date> with no uniqueness check, so a second
--    event with the same title and day failed its insert on
--    discussions_slug_idx. A fork that kept the title and date hit that every
--    time, and so does recreating a deleted event, since the discussion
--    outlives it. Events now go through unique_discussion_slug like
--    gameservers and projects.
-- ============================================================

CREATE OR REPLACE FUNCTION public.create_discussion_for_entity()
  RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path TO ''
AS $function$
DECLARE
  target_col        text  := TG_ARGV[0];
  target_topic_slug text  := TG_ARGV[1];
  found_topic_id    uuid;
  entity_title      text;
  entity_desc       text;
  entity_slug       text;
  entity_created_by uuid;
  new_json          jsonb := to_jsonb(NEW);
BEGIN
  IF target_topic_slug IS NOT NULL THEN
    SELECT id INTO found_topic_id
    FROM public.discussion_topics
    WHERE slug = target_topic_slug;
  END IF;
  IF new_json ? 'title' THEN
    entity_title := new_json ->> 'title';
  ELSIF new_json ? 'name' THEN
    entity_title := new_json ->> 'name';
  ELSIF new_json ? 'username' THEN
    entity_title := new_json ->> 'username';
  END IF;
  IF new_json ? 'description' THEN
    entity_desc := new_json ->> 'description';
  ELSIF new_json ? 'introduction' THEN
    entity_desc := new_json ->> 'introduction';
  END IF;
  IF target_col = 'event_id' AND entity_title IS NOT NULL AND entity_title <> '' THEN
    entity_slug := public.unique_discussion_slug(
      'event-'
      || public.slugify(entity_title)
      || '-'
      || to_char((new_json ->> 'date')::timestamptz AT TIME ZONE 'UTC', 'YYYY-MM-DD')
    );
  ELSIF target_col = 'gameserver_id' AND entity_title IS NOT NULL AND entity_title <> '' THEN
    entity_slug := public.unique_discussion_slug(
      'gameserver-' || public.slugify(entity_title)
    );
  ELSIF target_col = 'project_id' AND entity_title IS NOT NULL AND entity_title <> '' THEN
    entity_slug := public.unique_discussion_slug(
      'project-' || public.slugify(entity_title)
    );
  END IF;
  IF target_col = 'profile_id' THEN
    entity_created_by := NEW.id;
  ELSIF new_json ? 'created_by' THEN
    entity_created_by := (new_json ->> 'created_by')::uuid;
  ELSE
    entity_created_by := NULL;
  END IF;
  EXECUTE format(
    'INSERT INTO public.discussions (%I, discussion_topic_id, title, description, slug, created_by)
     VALUES ($1, $2, $3, $4, $5, $6)',
    target_col
  )
  USING NEW.id, found_topic_id, entity_title, entity_desc, entity_slug, entity_created_by;
  RETURN NEW;
END;
$function$;

-- ============================================================
-- 2. fork_event
--    The client used to cap the old series and insert the new one as two
--    requests. When the insert failed the cap stayed, and every retry
--    appended another UNTIL. Both writes now share a transaction, which also
--    holds the Discord and Google sync requests back until it commits.
--    SECURITY INVOKER, so the caller's events policies decide both writes.
-- ============================================================

CREATE FUNCTION public.fork_event(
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
    (SELECT auth.uid()),
    (SELECT auth.uid())
  )
  RETURNING id INTO new_id;

  RETURN new_id;
END;
$$;

COMMENT ON FUNCTION public.fork_event(bigint, timestamptz, jsonb) IS
  'Ends a recurring event at p_until and inserts p_new_event as the series that continues it, in one transaction. Returns the new event id.';

REVOKE EXECUTE ON FUNCTION public.fork_event(bigint, timestamptz, jsonb) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.fork_event(bigint, timestamptz, jsonb) TO authenticated;
