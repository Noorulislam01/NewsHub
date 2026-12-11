# Password Reset Email Investigation - One News Hub

## A. Code Implementation Verification ✅

The code implementation is **correct**:

### What the code does:
1. Calls `client.auth.resetPasswordForEmail(email, { redirectTo: window.location.origin })`
2. Uses the dynamic redirect URL based on current origin
3. Handles the `PASSWORD_RECOVERY` auth state event
4. Suppresses "User not found" errors for security (prevents email enumeration)

### Enhanced Logging Added:
I've added console logging to help diagnose the issue. When you test password reset, check the browser console (F12) for:
- `[Password Reset] Requesting reset for: <email>`
- `[Password Reset] Redirect URL: <url>`
- `[Password Reset] Request successful - email should be sent` (or error if fails)

---

## B. Investigation Steps (Do These in Order)

### Step 1: Check Browser Console & Network Tab

1. Open browser DevTools (F12)
2. Go to **Console** tab
3. Try the password reset with your email
4. Look for the `[Password Reset]` log messages
5. Go to **Network** tab
6. Look for the API request to Supabase (filter by `auth/v1/recover`)
7. Check the response:
   - **Status code 200**: Request accepted by Supabase
   - **Status code 400/401/500**: There's an error

### Step 2: Check Supabase Auth Logs

1. Go to your Supabase project dashboard
2. Navigate to **Logs → Auth Logs**
3. Filter by: `resetPasswordForEmail` or your email address
4. Look for:
   - ✅ `Password recovery email sent` - Email was sent successfully
   - ❌ `SMTP connection failed` - SMTP configuration issue
   - ❌ `User not found` - Email not registered
   - ❌ `Email not confirmed` - User needs to confirm email first

### Step 3: Verify Supabase URL Configuration

**This is a common cause of email issues.**

1. Go to **Authentication → URL Configuration**
2. Check **Site URL** - This should be your production URL (e.g., `https://yourapp.com`)
3. Check **Redirect URLs** - Must include:
   - Your production URL
   - Your development URL (if testing locally)
   - The exact redirect URL used in the code (`window.location.origin`)

**Important:** If you're testing on `localhost`, Supabase might not send emails for security reasons.

### Step 4: Check Email Confirmation Setting

1. Go to **Authentication → Providers → Email**
2. Check if **Confirm email** is enabled
3. If **YES**: Users MUST confirm their email before they can reset password
4. If **NO**: Users can reset password immediately

**To check if your email is confirmed:**
- Go to **Authentication → Users**
- Find your user
- Check the **Email Confirmed** column
- If it's `false`, you need to resend the confirmation email

### Step 5: Verify SMTP Configuration

**Gmail SMTP Specific Settings:**

1. Go to **Authentication → Emails → SMTP Settings**
2. Verify these settings:

| Setting | Correct Value |
|---------|---------------|
| SMTP Provider | Custom SMTP |
| SMTP Host | `smtp.gmail.com` |
| Port | Try **587** (STARTTLS) instead of 465 (SSL) |
| Sender Email | Your Gmail address |
| SMTP Username | Your full Gmail address |
| SMTP Password | Your 16-character Google App Password |

**Why port 587 might work better:**
- Port 465 = SSL (implicit)
- Port 587 = STARTTLS (explicit)
- Supabase might have issues with SSL connections to Gmail

### Step 6: Test Google App Password

1. Go to your Google Account security settings
2. Revoke the existing App Password
3. Create a new App Password
4. Update the SMTP Password in Supabase
5. Save and test again

### Step 7: Check Email Template

1. Go to **Authentication → Emails → Templates**
2. Click on **Reset Password** template
3. Verify the template is **enabled**
4. Check the template content includes:
   - `{{ .ConfirmationURL }}` or `{{ .SiteURL }}` variable
   - A clickable reset link

---

## C. Common Issues & Solutions

### Issue 1: "Email not sent" but no error in logs
**Cause:** Supabase won't send emails if the redirect URL is not in the allowed list.
**Solution:** Add your domain (including localhost for development) to Redirect URLs.

### Issue 2: "SMTP connection failed" in logs
**Cause:** Wrong port or authentication issue.
**Solution:** Try port 587 instead of 465, or regenerate the App Password.

### Issue 3: "User not found" in logs
**Cause:** The email is not registered or not confirmed.
**Solution:** Verify the user exists in Authentication → Users and email is confirmed.

### Issue 4: User exists but email never arrives
**Cause:** Email marked as spam, or Gmail blocked the email.
**Solution:** Check spam folder, or try sending to a different email address.

---

## D. Test Checklist

Before proceeding, ensure:

- [ ] Browser console shows `[Password Reset] Request successful`
- [ ] Network tab shows status 200 for the reset request
- [ ] Supabase Auth Logs show `Password recovery email sent`
- [ ] Your email is confirmed in Supabase Users table
- [ ] Your redirect URL is in Supabase URL Configuration
- [ ] SMTP settings are saved correctly
- [ ] App Password is valid and recently generated

---

## E. Debug Mode (Optional)

If the above doesn't reveal the issue, temporarily modify the code to see the actual error:

**In `src/features/auth/AuthProvider.jsx`, temporarily change:**

```javascript
if (error && !error.message?.includes('User not found')) {
  throw error;
}
```

**To:**

```javascript
if (error) {
  console.error('[Password Reset Full Error]', error);
  throw error; // Temporarily show all errors
}
```

This will show you the exact error message if there's an SMTP or configuration issue.

---

## F. Next Steps

After completing the investigation:

1. **Share the console logs** from the password reset attempt
2. **Share the Auth Logs** from Supabase (look for the reset request)
3. **Share your Supabase URL Configuration** (screenshot or text)
4. **Confirm whether the email is confirmed** in the Users table

With this information, we can pinpoint the exact cause and fix it.
