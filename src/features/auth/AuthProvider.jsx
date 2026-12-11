import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { isSupabaseConfigured, supabase } from '../../shared/supabase/client.js';

const AuthContext = createContext(null);

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);
  const [passwordRecovery, setPasswordRecovery] = useState(false);

  useEffect(() => {
    if (!supabase) {
      setLoading(false);
      return undefined;
    }

    let active = true;
    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, session) => {
      if (!active) return;
      setUser(session?.user || null);
      setLoading(false);
      if (event === 'PASSWORD_RECOVERY') setPasswordRecovery(true);
    });

    supabase.auth.getSession().then(({ data, error }) => {
      if (!active) return;
      if (error) console.error('Could not restore the Supabase session:', error.message);
      setUser(data?.session?.user || null);
      setLoading(false);
    });

    return () => {
      active = false;
      subscription.unsubscribe();
    };
  }, []);

  const requireClient = useCallback(() => {
    if (!supabase) throw new Error('Account sign-in is not configured yet. Add the Supabase project URL and publishable key to the app environment.');
    return supabase;
  }, []);

  const signUp = useCallback(async (email, password) => {
    const client = requireClient();
    
    // Check if email already exists by attempting sign-in with dummy password
    // This is a workaround for Supabase not enforcing unique emails
    try {
      const { error: checkError } = await client.auth.signInWithPassword({ 
        email, 
        password: 'check-existing-account-12345' 
      });
      
      // If we get "Invalid login credentials", email exists but password is wrong
      // If we get "User not found", email doesn't exist
      if (checkError?.message?.includes('Invalid login credentials')) {
        throw new Error('This email is already registered. Please sign in instead.');
      }
    } catch (checkError) {
      // If it's our duplicate email error, rethrow it
      if (checkError?.message?.includes('already registered')) {
        throw checkError;
      }
      // Otherwise continue with sign-up
    }
    
    const { data, error } = await client.auth.signUp({
      email,
      password,
      options: { emailRedirectTo: window.location.origin }
    });
    if (error) {
      const errorMessage = error.message || '';
      const errorCode = error.code || '';
      const isDuplicateEmail = 
        errorMessage.includes('already registered') || 
        errorMessage.includes('already exists') || 
        errorMessage.includes('duplicate') ||
        errorMessage.includes('User already registered') ||
        errorMessage.includes('email is already registered') ||
        errorCode === 'user_already_exists' ||
        errorCode === 'email_exists';
      
      if (isDuplicateEmail) {
        throw new Error('This email is already registered. Please sign in instead.');
      }
      throw error;
    }
    return data;
  }, [requireClient]);

  const signIn = useCallback(async (email, password) => {
    const client = requireClient();
    const { data, error } = await client.auth.signInWithPassword({ email, password });
    if (error) throw error;
    return data;
  }, [requireClient]);

  const sendPasswordReset = useCallback(async email => {
    const client = requireClient();
    const redirectUrl = window.location.origin;
    console.log('[Password Reset] Requesting reset for:', email);
    console.log('[Password Reset] Redirect URL:', redirectUrl);
    const { error } = await client.auth.resetPasswordForEmail(email, {
      redirectTo: redirectUrl
    });
    if (error) {
      console.error('[Password Reset] Error:', error);
      // Handle rate limiting specifically
      if (error.message?.includes('Too Many Requests') || error.message?.includes('only request this after')) {
        throw new Error('Please wait a moment before requesting another password reset email.');
      }
      // Don't throw error for password reset - always show success message for security
      // (prevents email enumeration attacks)
      if (!error.message?.includes('User not found')) {
        throw error;
      }
    } else {
      console.log('[Password Reset] Request successful - email should be sent');
    }
  }, [requireClient]);

  const updatePassword = useCallback(async password => {
    const client = requireClient();
    const { error } = await client.auth.updateUser({ password });
    if (error) throw error;
    setPasswordRecovery(false);
  }, [requireClient]);

  const clearPasswordRecovery = useCallback(() => setPasswordRecovery(false), []);

  const signOut = useCallback(async () => {
    const client = requireClient();
    const { error } = await client.auth.signOut();
    if (error) throw error;
    setPasswordRecovery(false);
  }, [requireClient]);

  const value = useMemo(() => ({
    user,
    loading,
    configured: isSupabaseConfigured,
    passwordRecovery,
    clearPasswordRecovery,
    signUp,
    signIn,
    sendPasswordReset,
    updatePassword,
    signOut
  }), [user, loading, passwordRecovery, clearPasswordRecovery, signUp, signIn, sendPasswordReset, updatePassword, signOut]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const auth = useContext(AuthContext);
  if (!auth) throw new Error('useAuth must be used inside AuthProvider.');
  return auth;
}
