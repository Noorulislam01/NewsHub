-- Migration: Email uniqueness is handled by Supabase Auth configuration
-- This file documents the required Supabase dashboard settings
-- Run the manual steps below in Supabase Dashboard instead of SQL

-- NOTE: You cannot add constraints to auth.users table directly
-- Email uniqueness must be enforced through Supabase Auth settings

-- Step 1: Go to Supabase Dashboard > Authentication > Providers > Email
-- Step 2: Disable "Allow duplicate emails" 
-- Step 3: Enable "Confirm email"
-- Step 4: Enable "Secure email change"

-- Verification query (read-only, safe to run)
SELECT email, COUNT(*) as count
FROM auth.users
GROUP BY email
HAVING COUNT(*) > 1;
