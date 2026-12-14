-- Mission 12: usernames must be unique.
-- schema.sql always said UNIQUE, but the live database never got the rule,
-- so Edit Profile could copy someone else's name.
-- "Kai" and "kai" count as the same name.
-- Run this once in the Supabase SQL Editor. It is safe to run again.
-- It fails if two users already share a name; rename one of them first.

CREATE UNIQUE INDEX IF NOT EXISTS users_username_lower_key
    ON public.users (LOWER(username));
