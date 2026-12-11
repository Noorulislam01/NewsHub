# Supabase Email Uniqueness Issue

## Problem
Users can create multiple accounts with the same email address, which is not secure or industry-standard practice.

## Root Cause
This is a **Supabase configuration issue**, not a code issue. Supabase is allowing duplicate emails to be created.

## Solutions

### Option 1: Fix Supabase Dashboard Settings (Recommended)

1. Go to your Supabase project dashboard
2. Navigate to **Authentication > Providers > Email**
3. Look for **"Allow duplicate emails"** setting
4. Ensure it is **disabled/unchecked**
5. Enable **"Confirm email"** for better security

### Option 2: Check Database Constraints

Run this SQL in Supabase SQL Editor:

```sql
-- Check if unique constraint exists
SELECT conname, pg_get_constraintdef(oid) 
FROM pg_constraint 
WHERE conrelid = 'auth.users'::regclass 
AND contype = 'u';

-- If no unique constraint on email, add it:
ALTER TABLE auth.users ADD CONSTRAINT users_email_unique UNIQUE (email);
```

### Option 3: Code Workaround (Already Implemented)

The code now includes a workaround that attempts to sign in with a dummy password before sign-up to detect if the email already exists. This works around Supabase's lack of email uniqueness enforcement.

## Testing

After fixing the Supabase configuration:
1. Try to sign up with an email that already exists
2. You should see: "This email is already registered. Please sign in instead."
3. The dialog should automatically switch to sign-in mode

## Security Note

Always ensure email uniqueness is enforced at the database level for production applications. Relying only on client-side checks is not secure.
