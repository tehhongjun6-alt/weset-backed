-- Mission 12, step 2: editable profiles and follows.
-- Run this once in the Supabase SQL Editor for an existing database.
-- It only adds things, so it is safe to run again.

-- 1. Profile fields on users
ALTER TABLE public.users
    ADD COLUMN IF NOT EXISTS bio TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS avatar_path TEXT;

ALTER TABLE public.users
    DROP CONSTRAINT IF EXISTS users_bio_length;

ALTER TABLE public.users
    ADD CONSTRAINT users_bio_length
        CHECK (LENGTH(bio) <= 160);

-- 2. Follows: one-way, no approval needed (separate from friendships)
CREATE TABLE IF NOT EXISTS public.follows (
    follower_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    following_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (follower_id, following_id),
    CONSTRAINT follows_not_self
        CHECK (follower_id <> following_id)
);

CREATE INDEX IF NOT EXISTS follows_following_idx
    ON public.follows (following_id);

ALTER TABLE public.follows ENABLE ROW LEVEL SECURITY;

-- 3. Avatar images: a public bucket, each user writes only to their own folder
INSERT INTO storage.buckets (
    id,
    name,
    public,
    file_size_limit,
    allowed_mime_types
)
VALUES (
    'avatars',
    'avatars',
    TRUE,
    1048576,
    ARRAY['image/jpeg', 'image/png', 'image/webp']
)
ON CONFLICT (id) DO UPDATE SET
    public = EXCLUDED.public,
    file_size_limit = EXCLUDED.file_size_limit,
    allowed_mime_types = EXCLUDED.allowed_mime_types;

DROP POLICY IF EXISTS "Authenticated users can upload their avatar"
    ON storage.objects;

CREATE POLICY "Authenticated users can upload their avatar"
ON storage.objects
FOR INSERT
TO authenticated
WITH CHECK (
    bucket_id = 'avatars'
    AND (storage.foldername(name))[1] = auth.uid()::TEXT
);
