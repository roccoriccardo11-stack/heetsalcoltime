import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import { supabase, isSupabaseConfigured } from '../lib/supabaseClient';

const AuthContext = createContext();

export const AuthProvider = ({ children }) => {
  // 1. Current Authenticated Profile
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);
  // Default to true (safe default) to NEVER flash "Setup Primo Owner" unexpectedly
  const [hasOwner, setHasOwner] = useState(true);
  const [moderators, setModerators] = useState([]);
  const [invitesList, setInvitesList] = useState([]);
  const [auditLogs, setAuditLogs] = useState([]);

  const userRoleRef = useRef(null);

  useEffect(() => {
    userRoleRef.current = user?.role;
  }, [user?.role]);

  // Check if an Owner exists in the system globally (Multi-layer server-side verification)
  const checkOwnerStatus = useCallback(async () => {
    if (!supabase) return true;

    try {
      // 1. Primary Check: Secure database RPC has_owner()
      const { data: rpcHasOwner, error: rpcErr } = await supabase.rpc('has_owner');
      if (!rpcErr && typeof rpcHasOwner === 'boolean') {
        setHasOwner(rpcHasOwner);
        return rpcHasOwner;
      }
      if (rpcErr) {
        console.warn('[Auth] has_owner RPC check warning:', rpcErr.message);
      }

      // 2. Secondary Check: Read public 'system_status' from app_state table (RLS allows select for anyone)
      const { data: stateData, error: stateErr } = await supabase
        .from('app_state')
        .select('value')
        .eq('key', 'system_status')
        .maybeSingle();

      if (!stateErr && stateData?.value && typeof stateData.value.has_owner === 'boolean') {
        setHasOwner(stateData.value.has_owner);
        return stateData.value.has_owner;
      }

      // 3. Tertiary Check: Direct query on profiles table for role='owner'
      const { data: ownerProfiles, error: profErr } = await supabase
        .from('profiles')
        .select('id')
        .eq('role', 'owner')
        .limit(1);

      if (!profErr && Array.isArray(ownerProfiles)) {
        const exists = ownerProfiles.length > 0;
        setHasOwner(exists);
        return exists;
      }
    } catch (e) {
      console.warn('[Auth] Error checking global owner status:', e);
    }

    // Safe fallback: default to true to protect system
    return true;
  }, []);

  // Fetch full user profile from 'profiles' table using auth.users.id (UUID)
  const fetchUserProfile = useCallback(async (userId, fallbackEmail = '') => {
    if (!supabase || !userId) return null;
    try {
      const { data, error } = await supabase
        .from('profiles')
        .select('id, email, name, role, avatar, is_active, created_at')
        .eq('id', userId)
        .maybeSingle();

      if (error) {
        console.error('[Auth] Error fetching profile from database for UUID', userId, ':', error.message);
        return null;
      }

      if (data) {
        return {
          id: data.id,
          email: data.email || fallbackEmail,
          name: data.name || fallbackEmail?.split('@')[0] || 'Utente',
          role: data.role || 'user',
          avatar: data.avatar || (data.role === 'owner' ? '👑' : data.role === 'moderator' ? '🛡️' : '⛷️'),
          isActive: data.is_active !== false,
          createdAt: data.created_at
        };
      }
      return null;
    } catch (e) {
      console.error('[Auth] Exception fetching profile:', e);
      return null;
    }
  }, []);

  // Safe Self-Healing: If user is authenticated in Supabase Auth but profile row is missing, sync standard user profile
  const ensureUserProfile = useCallback(async (authUser) => {
    if (!supabase || !authUser?.id) return null;

    // 1. Try to fetch existing profile
    let profile = await fetchUserProfile(authUser.id, authUser.email);
    if (profile) return profile;

    console.log('[Auth] Profile not found for authenticated UUID:', authUser.id, '— Creating default user profile...');

    const cleanEmail = (authUser.email || '').trim().toLowerCase();
    const cleanName = authUser.user_metadata?.name || cleanEmail.split('@')[0] || 'Utente';

    // 2. Standard user profile insert (NEVER automatically promote to owner)
    try {
      const { data: inserted, error: insertErr } = await supabase
        .from('profiles')
        .upsert({
          id: authUser.id,
          email: cleanEmail,
          name: cleanName,
          role: 'user',
          avatar: '⛷️',
          is_active: true
        }, { onConflict: 'id' })
        .select()
        .maybeSingle();

      if (inserted && !insertErr) {
        return {
          id: inserted.id,
          email: inserted.email,
          name: inserted.name,
          role: inserted.role || 'user',
          avatar: inserted.avatar || '⛷️',
          isActive: inserted.is_active !== false,
          createdAt: inserted.created_at
        };
      }
    } catch (err) {
      console.warn('[Auth] Exception creating fallback profile:', err);
    }

    // Final attempt fetch
    return await fetchUserProfile(authUser.id, cleanEmail);
  }, [fetchUserProfile]);

  // Load team data if authenticated as Owner or Moderator
  const loadOwnerData = useCallback(async (currentRole) => {
    if (!supabase) return;
    if (currentRole !== 'owner' && currentRole !== 'moderator') return;

    try {
      // Load all moderators
      const { data: profs } = await supabase
        .from('profiles')
        .select('id, email, name, role, avatar, is_active, created_at')
        .eq('role', 'moderator')
        .order('created_at', { ascending: false });

      if (profs) {
        setModerators(profs.map(p => ({
          id: p.id,
          email: p.email,
          name: p.name,
          role: p.role,
          avatar: p.avatar,
          isActive: p.is_active !== false,
          createdAt: p.created_at
        })));
      }

      // Load invites (Owner and Moderator)
      if (currentRole === 'owner' || currentRole === 'moderator') {
        const { data: invs } = await supabase
          .from('moderator_invites')
          .select('*')
          .order('created_at', { ascending: false });

        if (invs) setInvitesList(invs);
      }

      // Load audit logs
      const { data: logs } = await supabase
        .from('audit_logs')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(100);

      if (logs) setAuditLogs(logs);
    } catch (err) {
      console.warn('[Auth] Error loading admin datasets:', err);
    }
  }, []);

  // Helper to record an administrative action
  const recordAuditAction = useCallback(async (action, target, details) => {
    if (!supabase || !user) return;
    try {
      await supabase.from('audit_logs').insert({
        actor_id: user.id,
        actor_email: user.email,
        actor_name: user.name,
        actor_role: user.role,
        action,
        target: target || 'Generale',
        details: details || ''
      });
    } catch (e) {
      console.warn('[Auth] Audit log insert failed:', e);
    }
  }, [user]);

  // Initial Auth Listener & Session Setup (Single, Stable Lifecycle)
  useEffect(() => {
    let isMounted = true;

    if (!isSupabaseConfigured || !supabase) {
      setLoading(false);
      return;
    }

    const restoreSession = async (sessionUser) => {
      if (!sessionUser || !isMounted) return null;
      try {
        const profile = await ensureUserProfile(sessionUser);
        if (profile && isMounted) {
          if (profile.role === 'moderator' && !profile.isActive) {
            console.warn('[Auth] Account moderatore disattivato.');
            await supabase.auth.signOut();
            setUser(null);
            return null;
          }
          setUser(profile);
          if (profile.role === 'owner' || profile.role === 'moderator') {
            loadOwnerData(profile.role);
          }
          return profile;
        }
      } catch (err) {
        console.error('[Auth] Error restoring session:', err);
      }
      return null;
    };

    const initAuth = async () => {
      try {
        // 1. Verify global owner status first
        await checkOwnerStatus();

        // 2. Get current stored session from Supabase client
        const { data: { session }, error: sessionErr } = await supabase.auth.getSession();
        if (sessionErr) {
          console.warn('[Auth] getSession error:', sessionErr.message);
        }

        if (session?.user && isMounted) {
          await restoreSession(session.user);
        }
      } catch (err) {
        console.warn('[Auth] Init exception:', err);
      } finally {
        if (isMounted) setLoading(false);
      }
    };

    initAuth();

    // Listen to Supabase Auth state changes
    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, session) => {
      setTimeout(async () => {
        if (!isMounted) return;

        if (event === 'SIGNED_IN' || event === 'TOKEN_REFRESHED' || event === 'USER_UPDATED') {
          if (session?.user) {
            await restoreSession(session.user);
          }
        } else if (event === 'SIGNED_OUT') {
          setUser(null);
          setModerators([]);
          setInvitesList([]);
        }

        await checkOwnerStatus();
      }, 0);
    });

    // Real-time table updates for profiles, moderator invites and app_state system_status
    const channel = supabase
      .channel('schema_auth_realtime')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'profiles' }, async () => {
        await checkOwnerStatus();
        const currentRole = userRoleRef.current;
        if (currentRole === 'owner' || currentRole === 'moderator') {
          loadOwnerData(currentRole);
        }
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'moderator_invites' }, async () => {
        const currentRole = userRoleRef.current;
        if (currentRole === 'owner' || currentRole === 'moderator') {
          loadOwnerData(currentRole);
        }
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'app_state', filter: 'key=eq.system_status' }, async (payload) => {
        if (payload.new?.value && typeof payload.new.value.has_owner === 'boolean') {
          setHasOwner(payload.new.value.has_owner);
        }
      })
      .subscribe();

    return () => {
      isMounted = false;
      subscription?.unsubscribe();
      supabase.removeChannel(channel);
    };
  }, [checkOwnerStatus, ensureUserProfile, loadOwnerData]);

  // ==========================================
  // 1. INITIAL OWNER SETUP (Supabase Auth + Atomic Database RPC)
  // ==========================================
  const setupInitialOwner = async ({ name, email, password, confirmPassword }) => {
    if (!supabase) return { success: false, error: 'Database Supabase non configurato.' };

    const cleanName = (name || '').trim();
    const cleanEmail = (email || '').trim().toLowerCase();
    const cleanPass = password || '';

    if (!cleanName) return { success: false, error: 'Inserisci il tuo nome e cognome.' };
    if (!cleanEmail || !cleanEmail.includes('@')) return { success: false, error: 'Inserisci un indirizzo email valido.' };
    if (cleanPass.length < 6) return { success: false, error: 'La password deve avere almeno 6 caratteri.' };
    if (cleanPass !== confirmPassword) return { success: false, error: 'Le password inserite non coincidono.' };

    // 1. Pre-check: verify NO Owner exists
    const alreadyHasOwner = await checkOwnerStatus();
    if (alreadyHasOwner) {
      return {
        success: false,
        error: 'BLOCCATO: Un account OWNER è già stato registrato nel database. La procedura di configurazione iniziale è disabilitata per sempre.'
      };
    }

    try {
      // 2. Register via Supabase Authentication
      let currentSession = null;
      let currentUser = null;

      const { data: authData, error: authError } = await supabase.auth.signUp({
        email: cleanEmail,
        password: cleanPass,
        options: {
          data: { name: cleanName }
        }
      });

      if (authError) {
        const errorMsg = (authError.message || '').toLowerCase();
        // If user already exists in auth.users, perform login
        if (errorMsg.includes('already') || errorMsg.includes('registered') || errorMsg.includes('exists')) {
          const { data: signInData, error: signInErr } = await supabase.auth.signInWithPassword({
            email: cleanEmail,
            password: cleanPass
          });
          if (signInErr) {
            return {
              success: false,
              error: 'Questa email è già registrata in Supabase Auth. Verifica la password inserita o effettua il login.'
            };
          }
          currentSession = signInData.session;
          currentUser = signInData.user;
        } else {
          return { success: false, error: authError.message };
        }
      } else {
        if (authData?.user && Array.isArray(authData.user.identities) && authData.user.identities.length === 0) {
          const { data: signInData, error: signInErr } = await supabase.auth.signInWithPassword({
            email: cleanEmail,
            password: cleanPass
          });
          if (signInErr) {
            return {
              success: false,
              error: 'Questa email è già registrata in Supabase Auth. Inserisci la password corretta per accedere.'
            };
          }
          currentSession = signInData.session;
          currentUser = signInData.user;
        } else {
          currentSession = authData?.session || null;
          currentUser = authData?.user || null;
        }
      }

      // Verify session explicitly
      if (!currentSession) {
        const { data: sessionData } = await supabase.auth.getSession();
        currentSession = sessionData?.session || null;
        if (sessionData?.session?.user) {
          currentUser = sessionData.session.user;
        }
      }

      if (!currentSession || !currentUser) {
        return {
          success: false,
          requiresVerification: true,
          error: `Registrazione completata! Per motivi di sicurezza Supabase richiede la verifica dell'email: controlla la tua casella di posta (${cleanEmail}), clicca sul link di conferma e poi effettua il login per attivare l'account OWNER.`
        };
      }

      // 3. Promote to 'owner' via secure atomic database RPC (uses auth.uid() from verified session)
      const { error: rpcError } = await supabase.rpc('setup_initial_owner', {
        p_name: cleanName
      });

      if (rpcError) {
        return { success: false, error: rpcError.message };
      }

      // 4. Update system_status in app_state for instant public visibility
      try {
        await supabase.from('app_state').upsert({
          key: 'system_status',
          value: { has_owner: true, owner_configured_at: new Date().toISOString() },
          updated_at: new Date().toISOString()
        }, { onConflict: 'key' });
      } catch (stErr) {
        console.warn('[Auth] System status sync warning:', stErr);
      }

      // 5. Fetch and update session profile state
      const dbProfile = await fetchUserProfile(currentUser.id, currentUser.email || cleanEmail);
      const ownerProfile = dbProfile || {
        id: currentUser.id,
        email: cleanEmail,
        name: cleanName,
        role: 'owner',
        avatar: '👑',
        isActive: true,
        createdAt: new Date().toISOString()
      };

      setUser(ownerProfile);
      setHasOwner(true);
      await loadOwnerData('owner');
      recordAuditAction('INITIAL_OWNER_SETUP', cleanEmail, 'Primo account OWNER configurato con successo.');

      return { success: true, user: ownerProfile };
    } catch (err) {
      return { success: false, error: err.message || 'Errore durante il setup del primo Owner.' };
    }
  };

  // ==========================================
  // 2. STANDARD LOGIN (Supabase Auth: Email + Password)
  // ==========================================
  const login = async (emailOrUsername, password) => {
    if (!supabase) return { success: false, error: 'Database Supabase non configurato.' };

    const cleanEmail = (emailOrUsername || '').trim().toLowerCase();
    const cleanPass = password || '';

    if (!cleanEmail || !cleanPass) {
      return { success: false, error: 'Inserisci email e password.' };
    }

    try {
      const { data: authData, error: authError } = await supabase.auth.signInWithPassword({
        email: cleanEmail,
        password: cleanPass
      });

      if (authError) {
        if (authError.code === 'email_not_confirmed') {
          return { success: false, error: 'Conferma il tuo indirizzo dal link ricevuto via email, poi accedi.' };
        }
        return {
          success: false,
          error: authError.message.includes('Invalid login')
            ? 'Credenziali non corrette. Verifica email e password.'
            : authError.message
        };
      }

      if (!authData?.user) {
        return { success: false, error: 'Nessun utente trovato.' };
      }

      // Recupero / Sincronizzazione sicura del profilo tramite auth.users.id
      const profile = await ensureUserProfile(authData.user);

      if (!profile) {
        return {
          success: false,
          error: 'Impossibile recuperare o sincronizzare il profilo utente nel database. Riprova.'
        };
      }

      if (profile.role === 'moderator' && !profile.isActive) {
        await supabase.auth.signOut();
        return { success: false, error: 'Questo account moderatore è stato disattivato dall\'Owner.' };
      }

      setUser(profile);
      if (profile.role === 'owner' || profile.role === 'moderator') {
        loadOwnerData(profile.role);
      }

      recordAuditAction('LOGIN', 'Pannello Gestione', `Accesso effettuato con ruolo ${profile.role.toUpperCase()}`);

      return { success: true, user: profile };
    } catch (err) {
      return { success: false, error: err.message || 'Errore durante il login.' };
    }
  };

  // ==========================================
  // 3. PUBLIC REGISTRATION (Strictly creates 'user')
  // ==========================================
  const register = async (name, email, password) => {
    if (!supabase) return { success: false, error: 'Database Supabase non configurato.' };

    const cleanName = (name || '').trim();
    const cleanEmail = (email || '').trim().toLowerCase();
    const cleanPass = password || '';

    if (!cleanName) return { success: false, error: 'Inserisci il tuo nome.' };
    if (!cleanEmail || !cleanEmail.includes('@')) return { success: false, error: 'Inserisci un indirizzo email valido.' };
    if (cleanPass.length < 6) return { success: false, error: 'La password deve avere almeno 6 caratteri.' };

    try {
      const { data: authData, error: authError } = await supabase.auth.signUp({
        email: cleanEmail,
        password: cleanPass,
        options: {
          data: { name: cleanName }
        }
      });

      if (authError) {
        return { success: false, error: authError.message };
      }

      if (!authData?.user) {
        return { success: false, error: 'Registrazione non riuscita. Riprova.' };
      }

      if (!authData.session) return { success: true, requiresVerification: true };

      const profile = await ensureUserProfile(authData.session.user);
      if (!profile) return { success: false, error: 'Profilo non disponibile. Riprova ad accedere.' };

      setUser(profile);
      return { success: true, user: profile };
    } catch (err) {
      return { success: false, error: err.message || 'Errore durante la registrazione.' };
    }
  };

  // ==========================================
  // 4. VERIFY & REGISTER MODERATOR VIA INVITE
  // ==========================================
  const verifyInviteToken = useCallback(async (rawToken) => {
    if (!supabase || !rawToken) return { valid: false, error: 'Inserisci il codice invito.' };

    const cleanToken = rawToken.trim().toUpperCase();
    try {
      const { data, error } = await supabase.rpc('verify_invite_token', {
        p_token: cleanToken
      });

      if (error) {
        return { valid: false, error: error.message || 'Errore durante la verifica del codice.' };
      }

      if (!data || !data.valid) {
        return { valid: false, error: data?.error || 'Codice invito non valido o inesistente.' };
      }

      return { valid: true, invite: data.invite };
    } catch (err) {
      return { valid: false, error: 'Errore durante la verifica del codice.' };
    }
  }, []);

  const registerWithInvite = async ({ token, name, email, password }) => {
    if (!supabase) return { success: false, error: 'Database Supabase non configurato.' };

    const cleanName = (name || '').trim();
    const cleanEmail = (email || '').trim().toLowerCase();
    const cleanPass = password || '';
    const cleanToken = (token || '').trim().toUpperCase();

    if (!cleanName) return { success: false, error: 'Inserisci il tuo nome.' };
    if (!cleanEmail || !cleanEmail.includes('@')) return { success: false, error: 'Inserisci un indirizzo email valido.' };
    if (cleanPass.length < 6) return { success: false, error: 'La password deve avere almeno 6 caratteri.' };

    try {
      const { data: authData, error: authError } = await supabase.auth.signUp({
        email: cleanEmail,
        password: cleanPass,
        options: { data: { name: cleanName } }
      });

      if (authError && authError.code !== 'user_already_exists' && !/already registered/i.test(authError.message)) {
        return { success: false, error: authError.message };
      }

      let session = authData?.session;
      if (!session) {
        const { data, error } = await supabase.auth.signInWithPassword({
          email: cleanEmail,
          password: cleanPass
        });
        if (error || !data?.session) {
          return { success: false, error: 'Se hai ricevuto una mail di conferma, aprila e poi riapri lo stesso invito. Se hai già un account, usa la password di quell’account.' };
        }
        session = data.session;
      }

      const profile = await ensureUserProfile(session.user);
      if (!profile) return { success: false, error: 'Profilo non disponibile. Riprova tra poco.' };
      if (profile.role === 'owner') return { success: false, error: 'Usa un indirizzo diverso da quello del proprietario.' };

      const { error: rpcErr } = await supabase.rpc('register_moderator_with_invite', {
        p_name: cleanName,
        p_token: cleanToken
      });
      if (rpcErr) return { success: false, error: rpcErr.message };

      const modProfile = await fetchUserProfile(session.user.id);
      if (modProfile?.role !== 'moderator' || !modProfile.isActive) {
        return { success: false, error: 'Invito elaborato. Accedi di nuovo per aggiornare il profilo.' };
      }

      setUser(modProfile);
      return { success: true, user: modProfile };
    } catch (err) {
      return { success: false, error: err.message || 'Errore attivazione moderatore.' };
    }
  };

  // ==========================================
  // 5. OWNER & MODERATOR: EMIT & MANAGE INVITES VIA SECURE RPC
  // ==========================================
  const createModeratorInvite = async (emailToInvite = '', note = '') => {
    if (user?.role !== 'owner' && user?.role !== 'moderator') return { success: false, error: 'Riservato ad Owner e Moderatori.' };
    if (!supabase) return { success: false, error: 'Supabase non pronto.' };

    const cleanEmail = (emailToInvite || '').trim().toLowerCase();
    try {
      const { data, error } = await supabase.rpc('create_moderator_invite', {
        p_email: cleanEmail,
        p_note: note || ''
      });

      if (error) return { success: false, error: error.message };

      const origin = typeof window !== 'undefined' ? window.location.origin : '';
      const inviteLink = `${origin}/?invite=${data.token}`;

      if (data.invite) {
        setInvitesList(prev => [data.invite, ...prev]);
      }

      return { success: true, invite: data.invite, token: data.token, inviteLink };
    } catch (err) {
      return { success: false, error: err.message };
    }
  };

  const revokeModeratorInvite = async (inviteId) => {
    if (user?.role !== 'owner' && user?.role !== 'moderator') return { success: false, error: 'Riservato ad Owner e Moderatori.' };
    try {
      const { error } = await supabase.rpc('revoke_moderator_invite', {
        p_invite_id: inviteId
      });

      if (error) return { success: false, error: error.message };
      setInvitesList(prev => prev.map(i => i.id === inviteId ? { ...i, status: 'revoked' } : i));
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  };

  // ==========================================
  // 6. OWNER: MANAGE MODERATORS VIA SECURE RPC
  // ==========================================
  const deactivateModerator = async (modId) => {
    if (user?.role !== 'owner') return { success: false, error: 'Riservato all\'Owner.' };
    try {
      const { error } = await supabase.rpc('toggle_moderator_status', {
        p_mod_id: modId,
        p_active: false
      });

      if (error) return { success: false, error: error.message };
      setModerators(prev => prev.map(m => m.id === modId ? { ...m, isActive: false } : m));
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  };

  const activateModerator = async (modId) => {
    if (user?.role !== 'owner') return { success: false, error: 'Riservato all\'Owner.' };
    try {
      const { error } = await supabase.rpc('toggle_moderator_status', {
        p_mod_id: modId,
        p_active: true
      });

      if (error) return { success: false, error: error.message };
      setModerators(prev => prev.map(m => m.id === modId ? { ...m, isActive: true } : m));
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  };

  const removeModerator = async (modId) => {
    if (user?.role !== 'owner') return { success: false, error: 'Riservato all\'Owner.' };
    try {
      const { error } = await supabase.rpc('remove_moderator', {
        p_mod_id: modId
      });

      if (error) return { success: false, error: error.message };
      setModerators(prev => prev.filter(m => m.id !== modId));
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  };

  const updateSuperAdminProfile = async ({ name, password }) => {
    if (user?.role !== 'owner') return { success: false, error: 'Riservato all\'Owner.' };
    try {
      if (name) {
        const { error: rpcErr } = await supabase.rpc('update_my_profile', {
          p_name: name
        });
        if (rpcErr) return { success: false, error: rpcErr.message };
      }
      if (password && password.length >= 6) {
        await supabase.auth.updateUser({ password });
      }

      setUser(prev => ({ ...prev, name: name || prev.name }));
      recordAuditAction('MODIFICA_PROFILO_OWNER', user.email, 'Credenziali Owner aggiornate');
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  };

  // ==========================================
  // 7. PASSWORD RESET
  // ==========================================
  const requestPasswordReset = async (email) => {
    if (!supabase) return { success: false, error: 'Supabase non pronto.' };
    const cleanEmail = (email || '').trim().toLowerCase();
    if (!cleanEmail) return { success: false, error: 'Inserisci la tua email.' };

    try {
      const { error } = await supabase.auth.resetPasswordForEmail(cleanEmail, {
        redirectTo: window.location.origin
      });

      if (error) return { success: false, error: error.message };

      recordAuditAction('RICHIESTA_RESET_PASSWORD', cleanEmail, 'Inviata email di reset password');
      return {
        success: true,
        email: cleanEmail,
        message: `Email di recupero inviata a ${cleanEmail}! Controlla la tua casella di posta.`
      };
    } catch (err) {
      return { success: false, error: err.message };
    }
  };

  // ==========================================
  // 8. LOGOUT
  // ==========================================
  const logout = async () => {
    if (supabase) {
      await supabase.auth.signOut();
    }
    setUser(null);
  };

  const isOwner = user?.role === 'owner';
  const isModerator = (user?.role === 'moderator' && user?.isActive !== false);
  const canManage = isOwner || isModerator;
  const canManageTeam = isOwner;

  return (
    <AuthContext.Provider
      value={{
        user,
        loading,
        hasOwner,
        isOwner,
        isModerator,
        canManage,
        canManageTeam,
        isAdmin: canManage,
        isAuthenticated: !!user,
        moderators,
        invitesList,
        auditLogs,
        setupInitialOwner,
        login,
        register,
        verifyInviteToken,
        registerWithInvite,
        createModeratorInvite,
        revokeModeratorInvite,
        deactivateModerator,
        activateModerator,
        removeModerator,
        updateSuperAdminProfile,
        requestPasswordReset,
        logout,
        recordAuditAction
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => useContext(AuthContext);
