-- Same cause as 20261006195333: each of these gained a defaulted parameter
-- through CREATE OR REPLACE, which added an overload and left the old one
-- behind. PostgREST can't choose between the two when a caller omits the newer
-- parameter, and answers PGRST203.
--
-- The RSVP count and RSVP list both call get_effective_rsvps_for_occurrence
-- without p_occurrence_date when a series has no next occurrence. The other
-- four are only safe because every caller passes the newer parameter today.

DROP FUNCTION IF EXISTS public.get_effective_rsvps_for_occurrence(bigint);

DROP FUNCTION IF EXISTS public.get_admin_discussions_paginated(text, text[], text[], text, text, integer, integer);

DROP FUNCTION IF EXISTS public.get_discussion_reply_nearest_to_date(uuid, timestamptz, boolean, text, boolean);

DROP FUNCTION IF EXISTS public.list_storage_objects(text, text, integer, integer, text, text);

DROP FUNCTION IF EXISTS public.search_global(text, text[], integer);
