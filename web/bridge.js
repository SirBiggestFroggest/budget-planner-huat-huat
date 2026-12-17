/** The seam between the ledger bundle and everything outside it.
 *
 *  This is a plain classic script, so it runs to completion before the module
 *  bundle is evaluated. That ordering is the whole trick: by the time the
 *  bundle's top-level constants are built, `window.__hh` already exists, and
 *  the places the bundle was patched to call into it resolve.
 *
 *  What lives here:
 *    - the fresh-account starting state (no demo data, real dates)
 *    - partner-awareness, so a solo ledger never mentions a partner
 *    - sign-in through Supabase (Google, or a real emailed magic link)
 *    - the ledger document, stored per user in Supabase Postgres
 *
 *  The app still works with none of it. With no Supabase project configured,
 *  or with nobody signed in, the ledger lives in this browser's localStorage
 *  and the UI says so rather than pretending to sync.
 */
(function () {
  'use strict';

  var STORE_KEY = 'huat-huat.ledger.v2';
  var LEGACY_KEYS = ['huat-huat.ledger.v1'];
  var META_KEY = 'huat-huat.sync.v1';
  var DEVICE_KEY = 'huat-huat.device.v1';
  var PUSH_DEBOUNCE = 2500;

  var ME = 'nia'; // internal slot ids the bundle was built around
  var PARTNER = 'theo';
  var JOINT = 'joint';

  var UI = window.__hhUI;

  // -------------------------------------------------------------------------
  // Dates
  // -------------------------------------------------------------------------

  /** Local calendar date, not UTC — an entry belongs to the day the person is
   *  living in, not the day in Greenwich. */
  function todayISO() {
    var d = new Date();
    return (
      d.getFullYear() +
      '-' +
      String(d.getMonth() + 1).padStart(2, '0') +
      '-' +
      String(d.getDate()).padStart(2, '0')
    );
  }

  function thisMonth() {
    return todayISO().slice(0, 7);
  }

  // -------------------------------------------------------------------------
  // Fresh account
  // -------------------------------------------------------------------------

  /** Starter categories. Deliberately generic: a new ledger should be usable on
   *  day one without being someone else's budget. */
  var GROUPS = [
    ['housing', 'Housing', '#4F6E9A', ['Rent', 'Home & garden']],
    ['food', 'Food & Drink', '#B0542C', ['Groceries', 'Restaurants & bars', 'Coffee']],
    ['bills', 'Bills & Utilities', '#3F5A6E', ['Electric', 'Internet', 'Phone', 'Water & garbage', 'Subscriptions']],
    ['transport', 'Transport', '#6E8F5A', ['Car payment', 'Gas', 'Transit', 'Parking']],
    ['financial', 'Financial', '#8A5A7A', ['Student loan', 'Insurance', 'Fees']],
    ['personal', 'Personal & Fun', '#A88A2E', ['Flex money', 'Shopping', 'Fitness', 'Pets']],
    ['health', 'Health', '#7A7468', ['Medical', 'Pharmacy']],
    ['travel', 'Travel', '#C9A24A', ['Flights', 'Hotels']],
    ['income', 'Income', '#1F6F63', ['Paycheck', 'Invoice paid', 'Rental income', 'Dividends']],
  ];

  function slug(s) {
    return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
  }

  function initialsOf(name) {
    var parts = String(name || '').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return 'Y';
    if (parts.length === 1) return parts[0].slice(0, 1).toUpperCase();
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  }

  /** A ledger starts with one person and the joint pot. The partner slot is
   *  created only when someone actually adds a partner — until then nothing in
   *  the UI should imply a second person exists. */
  function freshMembers() {
    return [
      { id: ME, name: 'You', initial: 'Y', color: '#4F6E9A', email: null, kind: 'person' },
      { id: JOINT, name: 'Joint', initial: 'J', color: '#3F4A3A', kind: 'joint' },
    ];
  }

  function freshState() {
    var month = thisMonth();
    var groups = GROUPS.map(function (g) {
      return { id: g[0], label: g[1], color: g[2] };
    });
    var categories = GROUPS.reduce(function (acc, g) {
      g[3].forEach(function (text) {
        acc.push({ id: g[0] + ':' + slug(text), groupId: g[0], label: text });
      });
      return acc;
    }, []);

    return {
      members: freshMembers(),
      accounts: [],
      groups: groups,
      categories: categories,
      transactions: [],
      recurring: [],
      goals: [],
      holdings: [],
      dividends: [],
      shares: [],
      budgets: [
        {
          month: month,
          rollover: false,
          lines: groups
            .filter(function (g) {
              return g.id !== 'income';
            })
            .map(function (g) {
              return { id: 'bl_' + month + '_' + g.id, groupId: g.id, label: g.label, color: g.color, planned: 0 };
            }),
          flex: [{ memberId: ME, allowance: 0 }],
        },
      ],
      checkins: [],
      session: null,
      // Categories whose entries never leave this ledger. Empty by default:
      // sharing is the norm in a joint book, privacy is the deliberate choice.
      privateCategories: [],
      months: [month],
      today: todayISO(),
    };
  }

  /** Brings a stored ledger up to the current date.
   *
   *  `today` lives inside the saved state, which was harmless when the
   *  prototype had it frozen at a constant. Now that it is real, a ledger saved
   *  yesterday would still believe it is yesterday until something rewrote it.
   *  Rolling into a new month also needs that month to exist with the plan
   *  carried forward, mirroring what the app already does when an entry lands
   *  in a month it has not seen.
   */
  function rehydrate(state) {
    if (!state || typeof state !== 'object') return state;

    var month = thisMonth();
    var next = Object.assign({}, state, { today: todayISO() });

    // Entries merged in from the household are not ours to keep. They are
    // re-fetched every session, so a stored copy would double them on the next
    // merge and, worse, write another person's spending into our ledger row.
    if (Array.isArray(next.transactions)) {
      next.transactions = next.transactions.filter(function (t) {
        return !t || !t.fromShared;
      });
    }
    if (!Array.isArray(next.privateCategories)) next.privateCategories = [];

    if (!Array.isArray(next.months) || next.months.indexOf(month) !== -1) return next;
    next.months = next.months.concat([month]).sort();

    if (!Array.isArray(next.budgets) || next.budgets.some(function (b) { return b.month === month; })) {
      return next;
    }

    var last = next.budgets[next.budgets.length - 1];
    next.budgets = next.budgets
      .concat([
        {
          month: month,
          rollover: (last && last.rollover) || false,
          lines: ((last && last.lines) || []).map(function (line, i) {
            return Object.assign({}, line, { id: 'bl_' + month + '_' + i });
          }),
          flex: ((last && last.flex) || []).map(function (f) {
            return Object.assign({}, f);
          }),
        },
      ])
      .sort(function (a, b) {
        return a.month < b.month ? -1 : 1;
      });

    return next;
  }

  // -------------------------------------------------------------------------
  // Members and partner awareness
  //
  // Every one of these takes the ledger explicitly rather than reading a cached
  // copy. The bundle calls them during render, and a cache updated from an
  // effect would still hold the previous value at that point — so a partner
  // added a moment ago would not appear until something else re-rendered.
  // -------------------------------------------------------------------------

  function memberOf(state, id) {
    if (!state || !state.members) return null;
    for (var i = 0; i < state.members.length; i++) {
      if (state.members[i].id === id) return state.members[i];
    }
    return null;
  }

  function hasPartner(state) {
    return !!memberOf(state, PARTNER);
  }

  function meName(state) {
    var m = memberOf(state, ME);
    return (m && m.name) || 'You';
  }

  function partnerName(state) {
    var m = memberOf(state, PARTNER);
    return (m && m.name) || 'Partner';
  }

  /** Placeholder for the note field, which flags an entry for the other person.
   *  With nobody else on the ledger there is no one to flag it to. */
  function notePlaceholder(state, memberId) {
    if (!hasPartner(state)) return 'Add a note (optional)';
    var other = memberId === PARTNER ? meName(state) : partnerName(state);
    return 'Note for ' + other + ' (optional)';
  }

  /** " · Sam wrote 3, Alex wrote 1", or nothing at all when solo — every entry
   *  being yours is not worth a sentence. */
  function wroteSuffix(state, stats) {
    if (!hasPartner(state) || !stats) return '';
    return (
      ' · ' + meName(state) + ' wrote ' + stats.byNia + ', ' + partnerName(state) + ' wrote ' + stats.byTheo
    );
  }

  function wroteNote(state, stats) {
    if (!hasPartner(state) || !stats) return '';
    return meName(state) + ' ' + stats.byNia + ' · ' + partnerName(state) + ' ' + stats.byTheo;
  }

  /** Segments for the "who spent what" bar. */
  function spendParts(state, sums) {
    var parts = [{ value: sums.nia, color: 'var(--nia)', label: meName(state) }];
    if (hasPartner(state)) {
      parts.push({ value: sums.theo, color: 'var(--theo)', label: partnerName(state) });
    }
    parts.push({ value: sums.joint, color: 'var(--joint)', label: 'Joint' });
    return parts;
  }

  /** Columns for the recurring "who pays" breakdown. */
  function paidRows(state, sums) {
    var rows = [[meName(state) + ' paid', sums.nia, 'var(--nia)']];
    if (hasPartner(state)) {
      rows.push([partnerName(state) + ' paid', sums.theo, 'var(--theo)']);
    }
    rows.push(['Joint account', sums.joint, 'var(--joint)']);
    return rows;
  }

  /** Goal funding options. Splitting implies two people, so a solo ledger is
   *  offered only the one honest choice. */
  function splitOptions(state) {
    if (!hasPartner(state)) return [[ME, meName(state) + ' alone']];
    return [
      ['even', 'Split evenly'],
      ['income', 'By income'],
      [ME, meName(state) + ' alone'],
      [PARTNER, partnerName(state) + ' alone'],
    ];
  }

  function fundingSplit(state, formatted) {
    if (!hasPartner(state)) return meName(state) + ' ' + formatted[0];
    return meName(state) + ' ' + formatted[0] + ' · ' + partnerName(state) + ' ' + formatted[1];
  }

  // -------------------------------------------------------------------------
  // Identity written onto the ledger
  // -------------------------------------------------------------------------

  /** Keeps the joint avatar's initials in step with whoever is on the ledger. */
  function withJointInitials(members) {
    var people = members.filter(function (m) {
      return m.kind === 'person';
    });
    return members.map(function (m) {
      if (m.kind !== 'joint') return m;
      return Object.assign({}, m, {
        initial:
          people
            .map(function (p) {
              return (p.initial || '?')[0];
            })
            .join('') || 'J',
      });
    });
  }

  function withIdentity(state, profile) {
    var members = state.members.map(function (m) {
      if (m.id !== ME) return m;
      return Object.assign({}, m, {
        name: profile.name,
        email: profile.email || null,
        initial: initialsOf(profile.name),
        color: profile.color || m.color,
      });
    });

    var shares = (state.shares || []).filter(function (s) {
      return s.memberId !== ME;
    });
    shares = shares.concat([
      {
        id: 'sh_' + ME,
        memberId: ME,
        name: profile.name,
        email: profile.email || null,
        role: 'Full access',
        scope: 'Everything',
        status: 'active',
      },
    ]);

    return Object.assign({}, state, {
      members: withJointInitials(members),
      shares: shares,
      today: todayISO(),
    });
  }

  /** Adds, updates or removes the partner slot. */
  function withPartner(state, partner) {
    var members = state.members.filter(function (m) {
      return m.id !== PARTNER;
    });
    var shares = (state.shares || []).filter(function (s) {
      return s.memberId !== PARTNER;
    });

    if (partner) {
      // Keep the partner between the owner and the joint pot, so avatar rows
      // and member pickers read in a sensible order.
      var jointAt = -1;
      for (var i = 0; i < members.length; i++) {
        if (members[i].kind === 'joint') {
          jointAt = i;
          break;
        }
      }
      var row = {
        id: PARTNER,
        name: partner.name,
        initial: initialsOf(partner.name),
        color: partner.color || '#B0542C',
        email: partner.email || null,
        kind: 'person',
      };
      if (jointAt === -1) members.push(row);
      else members.splice(jointAt, 0, row);

      shares = shares.concat([
        {
          id: 'sh_' + PARTNER,
          memberId: PARTNER,
          name: partner.name,
          email: partner.email || null,
          role: 'Full access',
          scope: 'Everything',
          status: 'active',
        },
      ]);
    }

    return Object.assign({}, state, { members: withJointInitials(members), shares: shares });
  }

  // -------------------------------------------------------------------------
  // Local storage bookkeeping
  // -------------------------------------------------------------------------

  function readMeta() {
    try {
      return JSON.parse(localStorage.getItem(META_KEY)) || {};
    } catch (e) {
      return {};
    }
  }

  function writeMeta(patch) {
    try {
      localStorage.setItem(META_KEY, JSON.stringify(Object.assign(readMeta(), patch)));
    } catch (e) {
      /* storage can be unavailable; sync degrades, the app does not */
    }
  }

  /** Stable per-browser id, so a realtime echo of our own write is recognisable
   *  and does not bounce back as "your other device changed this". */
  function deviceId() {
    try {
      var id = localStorage.getItem(DEVICE_KEY);
      if (!id) {
        id = 'dev_' + Math.random().toString(36).slice(2, 10);
        localStorage.setItem(DEVICE_KEY, id);
      }
      return id;
    } catch (e) {
      return 'dev_ephemeral';
    }
  }

  // -------------------------------------------------------------------------
  // Supabase
  // -------------------------------------------------------------------------

  var cfg = window.HUAT_CONFIG || {};
  var configured =
    !!cfg.supabaseUrl &&
    !!cfg.supabaseAnonKey &&
    !/^YOUR_/.test(cfg.supabaseUrl) &&
    !/^YOUR_/.test(cfg.supabaseAnonKey);

  var sb = null;
  if (configured && window.supabase && window.supabase.createClient) {
    sb = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey, {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
    });
  }

  var user = null; // supabase auth user
  var latestState = null;
  var dispatch = null;
  var pushTimer = null;
  var sharedPushTimer = null;
  var applyingRemote = false;
  var started = false;
  var channel = null;

  function accountEmail() {
    return (user && user.email) || null;
  }

  function profileFromAuth() {
    if (!user) return null;
    var m = user.user_metadata || {};
    return {
      name: m.full_name || m.name || (user.email ? user.email.split('@')[0] : 'You'),
      email: user.email || null,
    };
  }

  // -------------------------------------------------------------------------
  // Applying a ledger from elsewhere
  // -------------------------------------------------------------------------

  /** The bundle's reducer already has an `import` case that swaps the whole
   *  ledger, which is exactly what adopting a remote copy needs. */
  /** Swap the whole ledger.
   *
   *  `fromRemote` matters more than it looks. The save effect calls back into
   *  onState after every change, and onState is what schedules the push to
   *  Supabase. Suppressing that is right when the new state just arrived FROM
   *  the server — echoing it straight back is pointless — but it was being
   *  suppressed for locally-made changes too. Editing your name, your
   *  categories or your private list went into localStorage and never into the
   *  database, so the next page load pulled the untouched remote copy and the
   *  edit silently reverted.
   */
  function applyState(next, fromRemote) {
    if (!dispatch || !next) return;
    if (fromRemote) {
      applyingRemote = true;
      // Cleared on a macrotask, after React has flushed the reducer and run the
      // save effect that calls back into onState.
      window.setTimeout(function () {
        applyingRemote = false;
      }, 0);
    }
    dispatch({ t: 'import', state: next });
  }

  // -------------------------------------------------------------------------
  // Pull / push
  // -------------------------------------------------------------------------

  async function pull() {
    if (!sb || !user) return null;
    var res = await sb.from('ledgers').select('state, updated_at, device').eq('user_id', user.id).maybeSingle();
    if (res.error) throw res.error;
    if (!res.data) return null;
    return { state: res.data.state, updatedAt: res.data.updated_at, device: res.data.device };
  }

  async function push(state) {
    if (!sb || !user) return null;
    var res = await sb
      .from('ledgers')
      .upsert({ user_id: user.id, state: state, device: deviceId() }, { onConflict: 'user_id' })
      .select('updated_at')
      .single();
    if (res.error) throw res.error;
    return res.data.updated_at;
  }

  function schedulePush() {
    if (!sb || !user) return;
    window.clearTimeout(pushTimer);
    pushTimer = window.setTimeout(pushNow, PUSH_DEBOUNCE);
  }

  async function pushNow() {
    if (!sb || !user || !latestState) return;
    try {
      UI.status('Saving…', 'ok', true);
      var updatedAt = await push(latestState);
      writeMeta({ syncedAt: updatedAt, localChangedAt: null });
      UI.status('Saved');
    } catch (err) {
      console.error('[sync] push failed', err);
      UI.status('Offline — saved in this browser', 'error');
    }
  }

  /** Decides whose copy wins and applies it. Last write wins, judged by the
   *  server's clock rather than any browser's. */
  async function reconcile(reason) {
    if (!sb || !user) return;
    var meta = readMeta();
    try {
      var remote = await pull();

      if (!remote) {
        await pushNow(); // nothing up there yet; this browser seeds the account
        return;
      }

      var localChanged = meta.localChangedAt;
      var remoteIsNewer = !localChanged || remote.updatedAt > localChanged;

      if (remoteIsNewer) {
        applyState(rehydrate(remote.state), true);
        writeMeta({ syncedAt: remote.updatedAt, localChangedAt: null });
        UI.status(reason === 'remote' ? 'Updated from your other device' : 'Ledger loaded');
      } else {
        await pushNow();
      }
    } catch (err) {
      console.error('[sync] reconcile failed', err);
      UI.status('Could not reach the server', 'error');
    }
  }

  function watchRemote() {
    if (!sb || !user || channel) return;
    channel = sb
      .channel('ledger:' + user.id)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'ledgers', filter: 'user_id=eq.' + user.id },
        function (payload) {
          var row = payload.new || {};
          if (row.device && row.device === deviceId()) return; // our own write
          reconcile('remote');
        },
      )
      .subscribe();
  }

  function unwatchRemote() {
    if (channel && sb) {
      try {
        sb.removeChannel(channel);
      } catch (e) {
        /* already gone */
      }
    }
    channel = null;
  }

  // -------------------------------------------------------------------------
  // Sign-in
  // -------------------------------------------------------------------------

  /** Shown when there is no Supabase project behind the site.
   *
   *  It must offer a way forward as well as an explanation: without one, both
   *  sign-in buttons are dead ends and an unconfigured deployment cannot be
   *  opened at all, which makes it impossible to even look at.
   */
  function notConfigured(appDispatch) {
    UI.message(
      'No account storage yet',
      'This site has no Supabase project configured, so there is nowhere to keep ' +
        'an account. You can still use the ledger — it will be saved in this ' +
        'browser only, and will not follow you to another device.',
      true,
      {
        label: 'Use it in this browser',
        onClick: function () {
          localSignIn(appDispatch);
        },
      },
    );
  }

  var signInFlight = false;

  async function googleSignIn(appDispatch) {
    if (appDispatch) dispatch = appDispatch;
    if (signInFlight) return;
    if (!sb) return notConfigured(appDispatch);

    signInFlight = true;
    try {
      UI.message('Taking you to Google…', 'You will come straight back here once you are signed in.', false);
      var res = await sb.auth.signInWithOAuth({
        provider: 'google',
        options: { redirectTo: window.location.origin + window.location.pathname },
      });
      if (res.error) throw res.error;
      // On success the browser navigates away; nothing after this runs.
    } catch (err) {
      console.error('[auth] google sign-in failed', err);
      UI.message('Sign-in did not start', err.message || String(err), true);
    } finally {
      signInFlight = false;
    }
  }

  /** The prototype's "email me a sign-in link" never sent an email. Through
   *  Supabase it now genuinely does. */
  async function emailSignIn(appDispatch, email) {
    if (appDispatch) dispatch = appDispatch;
    var address = String(email || '').trim();
    if (!sb) return notConfigured(appDispatch);
    if (!address) {
      return UI.message('Need an email address', 'Type the address you want the sign-in link sent to.', true);
    }

    try {
      UI.message('Sending…', 'Asking for a sign-in link for ' + address + '.', false);
      var res = await sb.auth.signInWithOtp({
        email: address,
        options: { emailRedirectTo: window.location.origin + window.location.pathname },
      });
      if (res.error) throw res.error;
      UI.message('Check your inbox', 'A sign-in link is on its way to ' + address + '. Open it in this browser.', true);
    } catch (err) {
      console.error('[auth] magic link failed', err);
      UI.message('Could not send the link', err.message || String(err), true);
    }
  }

  /** Start using the app with no account at all. Honest about the trade. */
  function localSignIn(appDispatch, email) {
    if (appDispatch) dispatch = appDispatch;
    var base = latestState || freshState();
    var address = String(email || '').trim();
    var name = address ? address.split('@')[0] : 'You';
    var next = withIdentity(base, { name: name, email: address || null });
    next.session = { memberId: ME, email: address || null, name: name };
    applyState(next);
    UI.status('Saved in this browser only');
  }

  var signingOut = false;

  /** Signing out clears the screen first and tidies up afterwards.
   *
   *  It used to flush the ledger and revoke the session *before* telling the UI
   *  anything, which meant two network round trips stood between the click and
   *  any visible response. try/catch does not help there: it catches a
   *  rejection, not a request that simply hangs. On a slow or unreachable
   *  connection the button was indistinguishable from broken.
   *
   *  So the session is dropped immediately, and the flush and revoke happen
   *  behind it under a timeout. The worst case is now a ledger that syncs on
   *  next sign-in, rather than somebody stuck on a screen they asked to leave.
   */
  async function signOut(appDispatch) {
    if (appDispatch) dispatch = appDispatch;
    if (signingOut) return;
    signingOut = true;

    window.clearTimeout(pushTimer);
    window.clearTimeout(sharedPushTimer);

    var hadSession = !!(sb && user);
    var pending = latestState;

    unwatchRemote();
    unwatchHousehold();
    if (dispatch) dispatch({ t: 'signOut' });
    UI.status('Signed out');

    /** Never let one stalled call hold the rest up. */
    function bounded(promise) {
      return Promise.race([
        Promise.resolve(promise).catch(function () {}),
        new Promise(function (resolve) {
          window.setTimeout(resolve, 4000);
        }),
      ]);
    }

    // Drop the stored session first, with scope 'local'. Three reasons it is
    // not inside the `hadSession` branch below:
    //   - it touches no network, so it cannot stall;
    //   - without it, a revoke that times out leaves Supabase's token in
    //     localStorage and the next reload signs the person straight back in;
    //   - `hadSession` reflects *our* bookkeeping, and that can disagree with
    //     what Supabase has stored — if the session lookup stalled at startup,
    //     `user` is null while a perfectly good token sits on disk. Gating this
    //     on it would skip the one step that actually signs someone out.
    if (sb) {
      try {
        await sb.auth.signOut({ scope: 'local' });
      } catch (e) {
        /* nothing stored to clear */
      }
    }

    if (hadSession) {
      // Now the parts that do need the network, each bounded so neither can
      // hold up the other.
      await bounded(push(pending)); // `user` is still set, so this can write
      user = null;
      await bounded(sb.auth.signOut({ scope: 'global' })); // revoke server-side
    }

    user = null;
    household = null;
    householdMembers = [];
    writeMeta({ localChangedAt: null });
    signingOut = false;
  }

  // -------------------------------------------------------------------------
  // Profile
  // -------------------------------------------------------------------------

  function openProfile(appDispatch, state) {
    if (appDispatch) dispatch = appDispatch;
    var current = state || latestState || freshState();
    var me = memberOf(current, ME) || { name: 'You', email: null, color: '#4F6E9A' };
    var partner = memberOf(current, PARTNER);

    UI.profile({
      accountEmail: accountEmail(),
      me: { name: me.name, email: me.email, color: me.color },
      partner: partner ? { name: partner.name, email: partner.email, color: partner.color } : null,
      onSave: function (result) {
        var next = withIdentity(current, result.me);
        next = withPartner(next, result.partner);
        if (next.session) {
          next.session = Object.assign({}, next.session, { name: result.me.name, email: result.me.email });
        }
        applyState(next);
        UI.status('Profile updated');
      },
    });
  }

  // -------------------------------------------------------------------------
  // Households: two accounts, one shared book
  // -------------------------------------------------------------------------
  //
  // Each person keeps their own private ledger. A household is the overlap.
  // Entries flow into it automatically, except those in categories their owner
  // marked private — so the default is shared and privacy is the deliberate
  // choice, which is the way round a joint book actually works.
  //
  // Shared entries are rows rather than a second document, so two people adding
  // at the same moment cannot overwrite each other.

  var household = null; // { id, name }
  var householdMembers = []; // rows from household_members
  var sharedChannel = null;

  function isPrivateCategory(state, categoryId) {
    if (!categoryId || !state) return false;
    return (state.privateCategories || []).indexOf(categoryId) !== -1;
  }

  /** My transactions that are allowed into the shared book. */
  function shareableTransactions(state) {
    return (state.transactions || []).filter(function (t) {
      return t && !t.fromShared && !isPrivateCategory(state, t.categoryId);
    });
  }

  /** The other people in the household. */
  function otherMembers() {
    return householdMembers.filter(function (m) {
      return !user || m.user_id !== user.id;
    });
  }

  async function loadHousehold() {
    if (!sb || !user) return null;

    // Invitations are NOT claimed here. Anyone can invite any email address, so
    // joining a ledger has to be a choice the invited person makes; see
    // checkInvitations(). Only memberships this account actually accepted count.
    var mine = await sb
      .from('household_members')
      .select('household_id')
      .eq('user_id', user.id)
      .eq('status', 'active')
      .order('created_at', { ascending: true })
      .limit(1);
    if (mine.error) throw mine.error;

    var id = mine.data && mine.data[0] && mine.data[0].household_id;
    if (!id) {
      household = null;
      householdMembers = [];
      return null;
    }

    var h = await sb.from('households').select('id,name,join_code,max_members').eq('id', id).maybeSingle();
    if (h.error) throw h.error;
    household = h.data || null;

    var members = await sb
      .from('household_members')
      .select('id,user_id,email,display_name,color,status')
      .eq('household_id', id);
    if (members.error) throw members.error;
    householdMembers = members.data || [];

    return household;
  }

  /** Creates the household on first invite. The inviter is a member too. */
  async function ensureHousehold(name) {
    if (household) return household;
    if (!sb || !user) throw new Error('Sign in first.');

    var created = await sb
      .from('households')
      .insert({ name: name || 'Our ledger', created_by: user.id })
      .select('id,name,join_code,max_members')
      .single();
    if (created.error) throw created.error;

    var me = await sb.from('household_members').insert({
      household_id: created.data.id,
      user_id: user.id,
      email: user.email,
      display_name: meName(latestState || freshState()),
      status: 'active',
    });
    if (me.error) throw me.error;

    household = created.data;
    await loadHousehold();
    return household;
  }

  async function inviteMember(email, displayName) {
    var address = String(email || '').trim().toLowerCase();
    if (!address) throw new Error('Enter an email address.');
    if (user && address === String(user.email || '').toLowerCase()) {
      throw new Error('That is your own address.');
    }

    await ensureHousehold();
    var res = await sb.from('household_members').insert({
      household_id: household.id,
      email: address,
      display_name: displayName || address.split('@')[0],
      color: '#B0542C',
      status: 'invited',
    });
    // 23505 is a unique violation: already invited, which is not an error here.
    if (res.error && res.error.code !== '23505') throw res.error;
    await loadHousehold();
  }

  async function removeMember(memberRowId) {
    var res = await sb.from('household_members').delete().eq('id', memberRowId);
    if (res.error) throw res.error;
    await loadHousehold();
  }

  // --- pushing our side ----------------------------------------------------

  /** Mirrors our shareable entries into the household, and withdraws any that
   *  no longer qualify — deleted, or moved into a private category. */
  async function pushShared(state) {
    if (!sb || !user || !household) return;

    var mine = shareableTransactions(state);
    var rows = mine.map(function (t) {
      return { household_id: household.id, author_id: user.id, source_tx_id: t.id, tx: t };
    });

    if (rows.length) {
      var up = await sb
        .from('shared_entries')
        .upsert(rows, { onConflict: 'household_id,author_id,source_tx_id' });
      if (up.error) throw up.error;
    }

    // Withdraw anything of ours up there that is no longer shareable.
    var existing = await sb
      .from('shared_entries')
      .select('source_tx_id')
      .eq('household_id', household.id)
      .eq('author_id', user.id);
    if (existing.error) throw existing.error;

    var keep = {};
    mine.forEach(function (t) {
      keep[t.id] = true;
    });
    var stale = (existing.data || [])
      .map(function (r) {
        return r.source_tx_id;
      })
      .filter(function (id) {
        return !keep[id];
      });

    if (stale.length) {
      var del = await sb
        .from('shared_entries')
        .delete()
        .eq('household_id', household.id)
        .eq('author_id', user.id)
        .in('source_tx_id', stale);
      if (del.error) throw del.error;
    }
  }

  // --- pulling their side --------------------------------------------------

  /** Entries other members shared, shaped as transactions attributed to the
   *  partner slot. Marked `fromShared` so they are stripped before any save and
   *  never mistaken for our own. */
  async function pullShared() {
    if (!sb || !user || !household) return [];

    var res = await sb
      .from('shared_entries')
      .select('author_id,source_tx_id,tx')
      .eq('household_id', household.id)
      .neq('author_id', user.id);
    if (res.error) throw res.error;

    return (res.data || []).map(function (row) {
      return Object.assign({}, row.tx, {
        id: 'shared_' + String(row.author_id).slice(0, 8) + '_' + row.source_tx_id,
        memberId: PARTNER,
        enteredBy: PARTNER,
        fromShared: true,
        reviewed: true,
      });
    });
  }

  /** Folds the household into the ledger: the partner slot takes their name and
   *  their shared entries join ours, so every existing screen shows both of you.
   *  Nothing new had to be built for that — the app already attributes each
   *  entry to a member. */
  async function mergeHousehold(state) {
    if (!household) return state;

    var others = otherMembers();
    var active = others.filter(function (m) {
      return m.status === 'active';
    });
    var face = active[0] || others[0];
    var next = state;

    if (face) {
      next = withPartner(next, {
        name: face.display_name || String(face.email || 'Partner').split('@')[0],
        email: face.email,
        color: face.color || '#B0542C',
      });
    }

    var theirs = [];
    try {
      theirs = await pullShared();
    } catch (err) {
      console.error('[household] could not read shared entries', err);
    }

    var ours = (next.transactions || []).filter(function (t) {
      return !t.fromShared;
    });

    return Object.assign({}, next, {
      transactions: ours.concat(theirs).sort(function (a, b) {
        return a.date < b.date ? 1 : -1;
      }),
    });
  }

  async function refreshHousehold(reason) {
    if (!sb || !user) return;
    try {
      await loadHousehold();
      if (!household || !latestState) return;
      var merged = await mergeHousehold(latestState);
      applyState(merged, true);
      latestState = merged;
      watchHousehold();
      if (reason === 'remote') UI.status('Updated from your household');
    } catch (err) {
      console.error('[household] refresh failed', err);
    }
  }

  function watchHousehold() {
    if (!sb || !user || !household || sharedChannel) return;
    sharedChannel = sb
      .channel('household:' + household.id)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'shared_entries', filter: 'household_id=eq.' + household.id },
        function (payload) {
          var row = payload.new || payload.old || {};
          if (row.author_id === user.id) return; // our own write echoing back
          refreshHousehold('remote');
        },
      )
      .subscribe();
  }

  function unwatchHousehold() {
    if (sharedChannel && sb) {
      try {
        sb.removeChannel(sharedChannel);
      } catch (e) {
        /* already gone */
      }
    }
    sharedChannel = null;
    household = null;
    householdMembers = [];
  }

  // -------------------------------------------------------------------------
  // The assistant
  // -------------------------------------------------------------------------

  /** Calls the Edge Function. The Gemini key lives there, never here: it is a
   *  real secret with no row level security behind it, so a page holding it
   *  would hand it to anyone who opened View Source. */
  async function askAssistant(body) {
    if (!sb) throw new Error('Sign in to use the assistant.');
    var res = await sb.functions.invoke('assistant', { body: body });
    if (res.error) throw new Error(res.error.message || 'The assistant could not be reached.');
    if (res.data && res.data.error) throw new Error(res.data.message || res.data.error);
    return res.data;
  }

  /** A compact digest — never the whole ledger. Private categories are stripped
   *  here too, so they are not merely hidden from the household: they never
   *  reach the model either. */
  function digest(state, month) {
    var m = month || thisMonth();
    var visible = (state.transactions || []).filter(function (t) {
      return (
        t &&
        typeof t.date === 'string' &&
        t.date.slice(0, 7) === m &&
        !isPrivateCategory(state, t.categoryId)
      );
    });

    var labelOf = {};
    (state.categories || []).forEach(function (c) {
      labelOf[c.id] = c.label;
    });

    var byCategory = {};
    var byMember = {};
    var income = 0;

    visible.forEach(function (t) {
      var who =
        t.memberId === PARTNER ? partnerName(state) : t.memberId === JOINT ? 'Joint' : meName(state);
      if (t.amount > 0) {
        income += t.amount;
      } else {
        var label = labelOf[t.categoryId] || 'Uncategorised';
        byCategory[label] = (byCategory[label] || 0) + Math.abs(t.amount);
        byMember[who] = (byMember[who] || 0) + Math.abs(t.amount);
      }
    });

    var planned = {};
    var budget = (state.budgets || []).filter(function (b) {
      return b.month === m;
    })[0];
    if (budget) {
      (budget.lines || []).forEach(function (line) {
        planned[line.label] = line.planned;
      });
    }

    var round = function (n) {
      return Math.round(n * 100) / 100;
    };

    return {
      month: m,
      entries: visible.length,
      income: round(income),
      byMember: byMember,
      byCategory: Object.keys(byCategory).map(function (label) {
        return { label: label, spent: round(byCategory[label]), planned: planned[label] };
      }),
    };
  }

  function uncategorised(state) {
    return (state.transactions || []).filter(function (t) {
      return t && !t.fromShared && !t.categoryId && t.amount < 0;
    });
  }

  /** Categorises everything still unsorted. Only the category id comes back,
   *  and it is accepted only if it is one we actually offered — the model does
   *  not get to invent a category, or write anything else into the entry. */
  async function categoriseAll(appDispatch, onProgress) {
    if (appDispatch) dispatch = appDispatch;
    var state = latestState;
    if (!state) return { done: 0, seen: 0 };

    var todo = uncategorised(state).slice(0, 25);
    if (!todo.length) return { done: 0, seen: 0 };

    var groupOf = {};
    (state.groups || []).forEach(function (g) {
      groupOf[g.id] = g.label;
    });
    var categories = (state.categories || []).map(function (c) {
      return { id: c.id, label: c.label, group: groupOf[c.groupId] };
    });

    var valid = {};
    categories.forEach(function (c) {
      valid[c.id] = true;
    });

    var applied = 0;
    for (var i = 0; i < todo.length; i++) {
      var t = todo[i];
      if (onProgress) onProgress(i + 1, todo.length);
      var out = await askAssistant({
        task: 'categorise',
        merchant: t.merchant,
        amount: t.amount,
        categories: categories,
      });
      var picked = out && out.result && out.result.categoryId;
      if (picked && valid[picked]) {
        dispatch({ t: 'updateTx', id: t.id, patch: { categoryId: picked } });
        applied++;
      }
    }

    return { done: applied, seen: todo.length };
  }

  // -------------------------------------------------------------------------
  // Context the assistant is given
  // -------------------------------------------------------------------------

  /** Richer than the monthly digest: enough recent detail to answer "which shop
   *  did we spend most at", plus a few months of totals for comparisons, plus
   *  the ids it needs to propose a change.
   *
   *  Still a summary, not the ledger. Private categories are removed here, so
   *  they are not merely hidden from the household — they never reach the model.
   */
  function chatContext(state) {
    var round = function (n) {
      return Math.round(n * 100) / 100;
    };

    var labelOf = {};
    (state.categories || []).forEach(function (c) {
      labelOf[c.id] = c.label;
    });
    var groupLabel = {};
    (state.groups || []).forEach(function (g) {
      groupLabel[g.id] = g.label;
    });

    var visible = (state.transactions || []).filter(function (t) {
      return t && !isPrivateCategory(state, t.categoryId);
    });

    // Last three months of per-category totals, for comparisons.
    var byMonth = (state.months || []).slice(-3).map(function (m) {
      var rows = {};
      var income = 0;
      visible.forEach(function (t) {
        if (String(t.date || '').slice(0, 7) !== m) return;
        if (t.amount > 0) {
          income += t.amount;
        } else {
          var label = labelOf[t.categoryId] || 'Uncategorised';
          rows[label] = (rows[label] || 0) + Math.abs(t.amount);
        }
      });
      var budget = (state.budgets || []).filter(function (b) {
        return b.month === m;
      })[0];
      var planned = {};
      if (budget) {
        (budget.lines || []).forEach(function (l) {
          planned[l.label] = l.planned;
        });
      }
      return {
        month: m,
        income: round(income),
        byCategory: Object.keys(rows).map(function (label) {
          return { label: label, spent: round(rows[label]), planned: planned[label] };
        }),
      };
    });

    // Enough individual entries to answer merchant-level questions, newest
    // first and capped — the whole ledger would be slow, costly, and more than
    // the question needs.
    var recent = visible
      .slice()
      .sort(function (a, b) {
        return a.date < b.date ? 1 : -1;
      })
      .slice(0, 80)
      .map(function (t) {
        return {
          date: t.date,
          merchant: t.merchant,
          amount: round(t.amount),
          category: labelOf[t.categoryId] || null,
          who: t.memberId === PARTNER ? partnerName(state) : t.memberId === JOINT ? 'Joint' : meName(state),
        };
      });

    return {
      today: state.today,
      thisMonth: thisMonth(),
      members: (state.members || []).map(function (m) {
        return { id: m.id, name: m.name };
      }),
      categories: (state.categories || [])
        .filter(function (c) {
          return !isPrivateCategory(state, c.id);
        })
        .map(function (c) {
          return { id: c.id, label: c.label, group: groupLabel[c.groupId] };
        }),
      budgetGroups: (state.groups || []).map(function (g) {
        return { id: g.id, label: g.label };
      }),
      goals: (state.goals || []).map(function (g) {
        return { id: g.id, label: g.label, target: g.target, saved: g.saved, due: g.due };
      }),
      accounts: (state.accounts || []).map(function (a) {
        return { id: a.id, label: a.label, balance: a.balance };
      }),
      // Holdings carry their units and last marked worth so the assistant can
      // work out a per-unit price and propose a new one. Without the units it
      // could fetch a price and have nothing to multiply it by.
      holdings: (state.holdings || []).map(function (h) {
        var units = Number(h.units) || 0;
        return {
          id: h.id,
          ticker: h.ticker,
          label: h.label,
          units: units,
          value: h.value,
          pricePerUnit: units > 0 ? Math.round((h.value / units) * 1e4) / 1e4 : null,
          valuedAt: h.valuedAt,
        };
      }),
      months: byMonth,
      recent: recent,
    };
  }

  // -------------------------------------------------------------------------
  // Proposed changes
  // -------------------------------------------------------------------------
  //
  // The model proposes; the person approves; only then does anything change.
  // Every argument is re-checked here against the real ledger, because a
  // plausible-looking id or a mistyped amount must not reach the reducer.

  function money(n) {
    var v = Number(n);
    return (v < 0 ? '-' : '') + Math.abs(v).toFixed(2);
  }

  function describeAction(action) {
    var state = latestState || freshState();
    var a = (action && action.args) || {};

    if (action.name === 'log_entry') {
      var cat = (state.categories || []).filter(function (c) {
        return c.id === a.categoryId;
      })[0];
      var who = memberOf(state, a.memberId) || memberOf(state, ME);
      var problem = null;
      if (typeof a.amount !== 'number' || !isFinite(a.amount) || a.amount === 0) {
        problem = 'That amount did not come through as a number.';
      } else if (a.categoryId && !cat) {
        problem = 'That category does not exist in your ledger.';
      }
      return {
        title: a.amount > 0 ? 'Log money in' : 'Log an entry',
        rows: [
          ['Amount', money(a.amount)],
          ['Merchant', a.merchant || '—'],
          ['Category', cat ? cat.label : 'Uncategorised'],
          ['Date', a.date || state.today],
          ['Paid by', who ? who.name : '—'],
        ].concat(a.note ? [['Note', a.note]] : []),
        problem: problem,
      };
    }

    if (action.name === 'set_budget_line') {
      var group = (state.groups || []).filter(function (g) {
        return g.id === a.groupId;
      })[0];
      return {
        title: 'Change this month’s budget',
        rows: [
          ['Category', group ? group.label : a.groupId],
          ['New plan', money(a.planned)],
        ].concat(a.reason ? [['Why', a.reason]] : []),
        problem: !group
          ? 'That budget category does not exist in your ledger.'
          : typeof a.planned !== 'number' || a.planned < 0
            ? 'That planned amount is not usable.'
            : null,
      };
    }

    if (action.name === 'set_goal_contribution') {
      var goal = (state.goals || []).filter(function (g) {
        return g.id === a.goalId;
      })[0];
      var member = memberOf(state, a.memberId) || memberOf(state, ME);
      return {
        title: 'Set a goal contribution',
        rows: [
          ['Goal', goal ? goal.label : a.goalId],
          ['Each month', money(a.amount)],
          ['From', member ? member.name : '—'],
        ].concat(a.reason ? [['Why', a.reason]] : []),
        problem: !goal ? 'That goal does not exist in your ledger.' : null,
      };
    }

    if (action.name === 'mark_value') {
      var holding = (state.holdings || []).filter(function (h) {
        return h.id === a.holdingId;
      })[0];
      var units = holding ? Number(holding.units) || 0 : 0;
      var price = Number(a.price);
      var worth = units > 0 && isFinite(price) ? Math.round(price * units * 100) / 100 : null;

      var why = null;
      if (!holding) why = 'That holding is not in your ledger.';
      else if (!isFinite(price) || price <= 0) why = 'That price did not come through as a number.';
      else if (units <= 0) why = 'That holding has no units, so a price cannot be turned into a value.';

      return {
        title: 'Mark a holding',
        rows: [
          ['Holding', holding ? holding.ticker + ' · ' + holding.label : a.holdingId],
          ['Price a unit', isFinite(price) ? money(price) : String(a.price)],
          ['Units', units ? String(units) : '—'],
          ['New worth', worth === null ? '—' : money(worth)],
        ].concat(a.source ? [['From', a.source]] : []),
        problem: why,
      };
    }

    return { title: 'Unknown change', rows: [], problem: 'This is not something the app can apply.' };
  }

  async function applyAction(action) {
    var state = latestState || freshState();
    var a = (action && action.args) || {};
    var described = describeAction(action);
    if (described.problem) throw new Error(described.problem);

    if (action.name === 'log_entry') {
      var valid = {};
      (state.categories || []).forEach(function (c) {
        valid[c.id] = true;
      });
      dispatch({
        t: 'addTx',
        tx: {
          amount: a.amount,
          merchant: a.merchant || '',
          categoryId: a.categoryId && valid[a.categoryId] ? a.categoryId : null,
          date: /^\d{4}-\d{2}-\d{2}$/.test(a.date || '') ? a.date : state.today,
          memberId: memberOf(state, a.memberId) ? a.memberId : (state.session && state.session.memberId) || ME,
          accountId: (state.accounts[0] && state.accounts[0].id) || null,
          note: a.note || '',
          flex: false,
          reviewed: true,
        },
      });
      return 'Saved ' + money(a.amount) + ' at ' + (a.merchant || 'an entry') + '.';
    }

    if (action.name === 'set_budget_line') {
      var budget = (state.budgets || []).filter(function (b) {
        return b.month === thisMonth();
      })[0];
      var line =
        budget &&
        (budget.lines || []).filter(function (l) {
          return l.groupId === a.groupId;
        })[0];
      if (!line) throw new Error('No budget line for that category this month.');
      dispatch({ t: 'setPlanned', month: thisMonth(), lineId: line.id, planned: a.planned });
      return 'Budget updated to ' + money(a.planned) + '.';
    }

    if (action.name === 'mark_value') {
      var mvHolding = (state.holdings || []).filter(function (h) {
        return h.id === a.holdingId;
      })[0];
      // describeAction has already refused anything missing or non-numeric, so
      // by here the holding exists and the price is real.
      var mvValue = Math.round(Number(a.price) * Number(mvHolding.units) * 100) / 100;
      dispatch({ t: 'markValue', id: mvHolding.id, value: mvValue });
      return mvHolding.ticker + ' marked at ' + money(mvValue);
    }

    if (action.name === 'set_goal_contribution') {
      dispatch({
        t: 'setContribution',
        goalId: a.goalId,
        memberId: memberOf(state, a.memberId) ? a.memberId : ME,
        amount: a.amount,
      });
      return 'Contribution set to ' + money(a.amount) + ' a month.';
    }

    throw new Error('This is not something the app can apply.');
  }

  // -------------------------------------------------------------------------
  // Panels
  // -------------------------------------------------------------------------

  function openSharing(appDispatch, state) {
    if (appDispatch) dispatch = appDispatch;
    var current = state || latestState || freshState();

    if (!sb || !user) {
      return UI.message(
        'Sign in first',
        'Sharing a ledger needs an account, so the other person has something to join.',
        true,
      );
    }

    var groupOf = {};
    (current.groups || []).forEach(function (g) {
      groupOf[g.id] = g.label;
    });

    UI.sharing({
      members: householdMembers,
      myUserId: user.id,
      categories: (current.categories || []).map(function (c) {
        return { id: c.id, label: c.label, group: groupOf[c.groupId] };
      }),
      privateCategories: current.privateCategories || [],

      onInvite: async function (email) {
        await inviteMember(email);
        UI.status('Invited ' + email);
        await refreshHousehold();
        return householdMembers;
      },

      onRemove: async function (rowId) {
        await removeMember(rowId);
        await refreshHousehold();
        return householdMembers;
      },

      onSavePrivate: function (ids) {
        var next = Object.assign({}, latestState || current, { privateCategories: ids });
        applyState(next);
        latestState = next;
        UI.status(ids.length ? ids.length + ' categories kept private' : 'Everything is shared');
        // Withdraw anything that just became private.
        pushShared(next).catch(function (err) {
          console.error('[household] withdrawing private entries failed', err);
        });
      },
    });
  }

  function openAssistant(appDispatch, state) {
    if (appDispatch) dispatch = appDispatch;
    var current = state || latestState || freshState();

    UI.assistant({
      unsorted: uncategorised(current).length,

      onSend: async function (history) {
        var out = await askAssistant({
          task: 'chat',
          messages: history,
          context: chatContext(latestState || current),
        });
        return { text: out.text, action: out.action };
      },

      describeAction: describeAction,
      applyAction: applyAction,

      quick: [
        {
          label: 'Summarise this month',
          run: async function () {
            var out = await askAssistant({ task: 'summarise', summary: digest(latestState || current) });
            return out.text;
          },
        },
        {
          label: 'Anything I should know?',
          run: async function () {
            var out = await askAssistant({ task: 'insights', summary: chatContext(latestState || current) });
            return out.text;
          },
        },
        {
          label: 'Sort uncategorised',
          run: async function () {
            var res = await categoriseAll(dispatch);
            return res.done
              ? 'Categorised ' + res.done + ' of ' + res.seen + ' entries. They are on the Transactions screen.'
              : 'Nothing left to sort.';
          },
        },
      ],
    });
  }

  // -------------------------------------------------------------------------
  // Managing category groups
  // -------------------------------------------------------------------------
  //
  // The bundle's reducer can add a group or a category but cannot rename or
  // remove one, so this rebuilds the affected slices and swaps the whole ledger
  // in through the `import` action it does support.
  //
  // The cascade is the delicate part. A group does not exist on its own: its
  // categories reference it, budget lines are keyed by it, and transactions
  // point at its categories. Removing one without following those links would
  // leave entries pointing at a category that no longer exists, which reads as
  // money vanishing. Here those entries become uncategorised instead — still
  // in the ledger, still in the totals, just waiting to be filed again.

  var GROUP_SWATCHES = [
    '#4F6E9A', '#BD7342', '#359735', '#883053', '#32328F', '#888830', '#359097', '#613F2E',
    '#955CA3', '#335B41', '#B8474F', '#376A25', '#4E335B', '#359769', '#BD428C', '#BD42BD',
  ];

  function slugId(label, taken) {
    var base = slug(label) || 'group';
    var id = base;
    var n = 2;
    while (taken[id]) id = base + '-' + n++;
    taken[id] = true;
    return id;
  }

  function applyCategoryModel(state, model) {
    var taken = {};
    (state.groups || []).forEach(function (g) { taken[g.id] = true; });

    var groups = [];
    var categories = [];
    var categoryMap = {}; // old category id -> new id, or null when dropped
    var keptGroupIds = {};

    model.forEach(function (g) {
      if (g.removed) {
        g.categories.forEach(function (c) { if (c.id) categoryMap[c.id] = null; });
        return;
      }
      var gid = g.id || slugId(g.label, taken);
      keptGroupIds[gid] = true;
      groups.push({ id: gid, label: g.label.trim(), color: g.color });

      g.categories.forEach(function (c) {
        var label = String(c.label || '').trim();
        if (c.removed || !label) {
          if (c.id) categoryMap[c.id] = null;
          return;
        }
        // Keep the existing id where there is one, so entries stay attached.
        var cid = c.id || gid + ':' + slug(label);
        categories.push({ id: cid, groupId: gid, label: label });
        if (c.id) categoryMap[c.id] = cid;
      });
    });

    // Entries whose category went away become uncategorised, not deleted.
    var transactions = (state.transactions || []).map(function (t) {
      if (!t.categoryId) return t;
      if (!(t.categoryId in categoryMap)) return t; // untouched group
      var next = categoryMap[t.categoryId];
      return next === t.categoryId ? t : Object.assign({}, t, { categoryId: next });
    });

    // Budget lines follow their group: dropped ones go, kept ones take the new
    // label and colour, and a new group gets a line so it can be planned.
    var budgets = (state.budgets || []).map(function (b) {
      var lines = (b.lines || []).filter(function (l) { return keptGroupIds[l.groupId]; });
      lines = lines.map(function (l) {
        var g = groups.filter(function (x) { return x.id === l.groupId; })[0];
        return g ? Object.assign({}, l, { label: g.label, color: g.color }) : l;
      });
      groups.forEach(function (g) {
        if (g.id === 'income') return; // income is tracked, not planned
        if (lines.some(function (l) { return l.groupId === g.id; })) return;
        lines.push({ id: 'bl_' + b.month + '_' + g.id, groupId: g.id, label: g.label, color: g.color, planned: 0 });
      });
      return Object.assign({}, b, { lines: lines });
    });

    // Recurring items and goals point at categories too.
    var recurring = (state.recurring || []).map(function (r) {
      if (!r.categoryId || !(r.categoryId in categoryMap)) return r;
      return Object.assign({}, r, { categoryId: categoryMap[r.categoryId] });
    });

    var privateCategories = (state.privateCategories || []).filter(function (id) {
      return !(id in categoryMap) || categoryMap[id];
    }).map(function (id) {
      return id in categoryMap ? categoryMap[id] : id;
    });

    return Object.assign({}, state, {
      groups: groups,
      categories: categories,
      transactions: transactions,
      budgets: budgets,
      recurring: recurring,
      privateCategories: privateCategories,
    });
  }

  function openCategories(appDispatch, state) {
    if (appDispatch) dispatch = appDispatch;
    var current = state || latestState || freshState();

    var usedByCategory = {};
    var usedByGroup = {};
    var groupOfCategory = {};
    (current.categories || []).forEach(function (c) { groupOfCategory[c.id] = c.groupId; });
    (current.transactions || []).forEach(function (t) {
      if (!t || !t.categoryId) return;
      usedByCategory[t.categoryId] = (usedByCategory[t.categoryId] || 0) + 1;
      var g = groupOfCategory[t.categoryId];
      if (g) usedByGroup[g] = (usedByGroup[g] || 0) + 1;
    });

    UI.categories({
      swatches: GROUP_SWATCHES,
      groups: (current.groups || []).map(function (g) {
        return {
          id: g.id,
          label: g.label,
          color: g.color,
          inUse: usedByGroup[g.id] || 0,
          categories: (current.categories || [])
            .filter(function (c) { return c.groupId === g.id; })
            .map(function (c) {
              return { id: c.id, label: c.label, inUse: usedByCategory[c.id] || 0 };
            }),
        };
      }),
      onSave: function (model) {
        var next = applyCategoryModel(latestState || current, model);
        applyState(next);
        latestState = next;
        UI.status('Categories updated');
      },
    });
  }

  // -------------------------------------------------------------------------
  // Deleting entries
  // -------------------------------------------------------------------------

  /** Bulk delete from the selection bar. The reducer has always supported
   *  deleteTx; nothing in the UI ever called it. */
  function deleteSelected(appDispatch, ids, toast, clearSelection) {
    if (appDispatch) dispatch = appDispatch;
    var list = (ids || []).slice();
    if (!list.length) return;

    UI.message(
      list.length === 1 ? 'Delete this entry?' : 'Delete ' + list.length + ' entries?',
      'This cannot be undone. Anything shared with your household is withdrawn too.',
      true,
      {
        label: 'Delete',
        onClick: function () {
          list.forEach(function (id) {
            dispatch({ t: 'deleteTx', id: id });
          });
          if (clearSelection) clearSelection({});
          if (toast) toast(list.length + (list.length === 1 ? ' entry deleted' : ' entries deleted'));
          // Withdraw them from the shared book as well, so a deleted entry does
          // not live on in the other person's view.
          if (household) {
            window.setTimeout(function () {
              pushShared(latestState).catch(function (err) {
                console.error('[household] withdrawing deleted entries failed', err);
              });
            }, 0);
          }
        },
      },
    );
  }

  // -------------------------------------------------------------------------
  // Keeping the modal overlay on the viewport
  // -------------------------------------------------------------------------
  //
  // The bundle's `.scrim` is position:fixed, which should always resolve
  // against the window. On one machine it was reported resolving against the
  // main column instead — the modal centred in the content area, with the
  // sidebar and header left undimmed. That happens when some ancestor creates
  // a containing block (a transform, filter, or contain), and it could not be
  // reproduced here across several widths and both pages.
  //
  // Rather than keep guessing, this measures the overlay once it appears and,
  // if it is not covering the window, compensates by the offset. Harmless when
  // everything is already correct, which is the case in every browser tested.

  function pinOverlay(scrim) {
    var r = scrim.getBoundingClientRect();
    var offByLeft = Math.abs(r.left) > 1;
    var offByTop = Math.abs(r.top) > 1;
    var tooNarrow = r.width < window.innerWidth - 2;
    var tooShort = r.height < window.innerHeight - 2;
    if (!offByLeft && !offByTop && !tooNarrow && !tooShort) return;

    console.warn('[huat] modal overlay was not covering the window; correcting', {
      left: Math.round(r.left),
      top: Math.round(r.top),
      width: Math.round(r.width),
      height: Math.round(r.height),
    });

    scrim.style.left = -r.left + 'px';
    scrim.style.top = -r.top + 'px';
    scrim.style.right = 'auto';
    scrim.style.bottom = 'auto';
    scrim.style.width = '100vw';
    scrim.style.height = '100vh';
  }

  function watchOverlays() {
    if (!window.MutationObserver) return;
    new MutationObserver(function (records) {
      records.forEach(function (rec) {
        Array.prototype.forEach.call(rec.addedNodes, function (node) {
          if (node.nodeType !== 1) return;
          if (node.classList && node.classList.contains('scrim')) {
            // After layout, not during the mutation.
            window.requestAnimationFrame(function () {
              pinOverlay(node);
            });
          }
        });
      });
    }).observe(document.documentElement, { childList: true, subtree: true });
  }

  // -------------------------------------------------------------------------
  // Join codes and ledger settings
  // -------------------------------------------------------------------------

  // No I, O, 0 or 1: these get read aloud and typed in by someone else, and
  // those four are the pairs people mistake.
  var CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

  function newJoinCode() {
    var out = '';
    var bytes = new Uint8Array(6);
    (window.crypto || window.msCrypto).getRandomValues(bytes);
    for (var i = 0; i < 6; i++) out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
    return out;
  }

  function tidyCode(text) {
    return String(text || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  }

  /** The join code and member cap live in columns added by a later version of
   *  schema.sql. If that has not been run, Postgres answers with
   *  "column households.join_code does not exist" — true, but useless to
   *  somebody who does not know a migration is outstanding. */
  function schemaError(err) {
    var m = (err && err.message) || '';
    if (/join_code|max_members|does not exist|schema cache|PGRST202|42703/i.test(m)) {
      return new Error(
        'Your database is missing the latest schema. Run supabase/schema.sql in the ' +
          'Supabase SQL editor, then try again.',
      );
    }
    return err;
  }

  async function setJoinCode(code) {
    if (!sb || !household) throw new Error('Create or join a ledger first.');
    var res = await sb
      .from('households')
      .update({ join_code: code })
      .eq('id', household.id)
      .select('id,name,join_code,max_members')
      .single();
    if (res.error) throw schemaError(res.error);
    household = res.data;
    return household;
  }

  async function setLedgerSettings(patch) {
    if (!sb || !household) throw new Error('Create or join a ledger first.');
    var res = await sb
      .from('households')
      .update(patch)
      .eq('id', household.id)
      .select('id,name,join_code,max_members')
      .single();
    if (res.error) throw schemaError(res.error);
    household = res.data;
    return household;
  }

  /** Joining is a database function, not a table write. There is deliberately
   *  no policy letting a stranger read `households`, because one would let
   *  anybody walk the table and harvest every ledger's code. */
  async function joinWithCode(code) {
    if (!sb || !user) throw new Error('Sign in before joining a ledger.');
    var clean = tidyCode(code);
    if (clean.length !== 6) throw new Error('A join code is six characters.');

    // One answer for "no such code" and "ledger is full", so a wrong guess
    // cannot be used to learn which codes exist.
    var notThisCode = 'That code did not work. Check it, or ask for a new one.';
    var res = await sb.rpc('join_household_with_code', { code: clean });
    if (res.error) {
      var m = res.error.message || '';
      if (/too many/i.test(m)) throw new Error('Too many attempts. Wait a few minutes and try again.');
      if (/does not match|full/i.test(m)) throw new Error(notThisCode);
      throw schemaError(res.error);
    }
    if (!res.data) throw new Error(notThisCode);
    await refreshHousehold();
    return res.data;
  }

  /** Asks whether to join a ledger somebody invited this account's email to.
   *
   *  Nothing is joined until the person presses Join. The prompt names the
   *  inviter by the address their sign-in proves, not by anything they typed,
   *  and says what joining shares. */
  async function checkInvitations() {
    if (!sb || !user || household) return;
    var res = await sb.rpc('pending_invites');
    if (res.error) {
      console.warn('[household] could not list invitations', res.error.message);
      return;
    }
    var inv = res.data && res.data[0];
    if (!inv) return;

    var who = inv.inviter_email || 'Someone';
    UI.message(
      'Join a shared ledger?',
      who +
        ' invited you to share a ledger. If you join, every entry you do not mark private ' +
        'becomes visible to them. Only join if you know them.',
      false,
      {
        label: 'Join',
        onClick: async function () {
          try {
            var joined = await sb.rpc('accept_invite', { invite_id: inv.id });
            if (joined.error) throw joined.error;
            await refreshHousehold();
            if (household && latestState) await pushShared(latestState);
            UI.status('Joined the shared ledger');
          } catch (err) {
            console.error('[household] accepting invitation failed', err);
            UI.message('Could not join', (err && err.message) || String(err), true);
          }
        },
      },
      {
        label: 'Decline',
        onClick: async function () {
          try {
            var gone = await sb.rpc('decline_invite', { invite_id: inv.id });
            if (gone.error) throw gone.error;
            await checkInvitations();
          } catch (err) {
            console.error('[household] declining invitation failed', err);
          }
        },
      },
    );
  }

  /** Asks the database whether the join-code columns exist yet.
   *
   *  Checked before the panel opens rather than when a write fails. Finding out
   *  by pressing a button and getting a Postgres column error is a poor way to
   *  learn a migration is outstanding — and the empty panel looks identical
   *  whether you have simply not made a ledger or the schema is behind.
   */
  async function schemaReady() {
    if (!sb) return false;
    var res = await sb.from('households').select('id,join_code,max_members').limit(1);
    return !res.error;
  }

  async function openSettings(appDispatch, state) {
    if (appDispatch) dispatch = appDispatch;

    if (!sb || !user) {
      return UI.message(
        'Sign in first',
        'Ledger settings live with your account, so there is nothing to adjust until you have one.',
        true,
      );
    }

    if (!(await schemaReady())) {
      return UI.message(
        'Database needs one more step',
        'Join codes and the people limit live in tables your project does not have yet. ' +
          'Open the Supabase SQL editor, run supabase/02-join-codes.sql, then come back.',
        true,
      );
    }

    UI.settings({
      household: household,
      memberCount: householdMembers.length,
      myUserId: user.id,

      onCreate: async function () {
        await ensureHousehold();
        var code = newJoinCode();
        await setJoinCode(code);
        await refreshHousehold();
        return household;
      },

      onRegenerate: async function () {
        var code = newJoinCode();
        await setJoinCode(code);
        return household;
      },

      onRevokeCode: async function () {
        await setJoinCode(null);
        return household;
      },

      onSave: async function (patch) {
        // The cap cannot go below the people already in the ledger; the
        // database would refuse the next join anyway, and a number that
        // contradicts the member list is just confusing.
        if (patch.max_members != null && patch.max_members < householdMembers.length) {
          throw new Error(
            'There are already ' + householdMembers.length + ' people here. Remove someone first.',
          );
        }
        await setLedgerSettings(patch);
        UI.status('Ledger settings saved');
        return household;
      },

      onJoin: async function (code) {
        await joinWithCode(code);
        UI.status('Joined the ledger');
        return household;
      },
    });
  }

  // -------------------------------------------------------------------------
  // Recurring items
  // -------------------------------------------------------------------------

  var CADENCES = ['Monthly', 'Every 2 weeks', 'Quarterly', 'Yearly'];

  /** The reducer has always had updateRecurring; nothing in the UI called it,
   *  so a repeating item could be created and deleted but never corrected. */
  function openRecurring(appDispatch, item) {
    if (appDispatch) dispatch = appDispatch;
    var state = latestState || freshState();
    if (!item) return;

    var groupOf = {};
    (state.groups || []).forEach(function (g) {
      groupOf[g.id] = g.label;
    });

    UI.recurring({
      item: item,
      cadences: CADENCES,
      categories: (state.categories || []).map(function (c) {
        return { id: c.id, label: c.label, group: groupOf[c.groupId] };
      }),
      accounts: (state.accounts || []).map(function (a) {
        return { id: a.id, label: a.label };
      }),
      members: (state.members || []).map(function (m) {
        return { id: m.id, name: m.name };
      }),
      onSave: function (patch) {
        dispatch({ t: 'updateRecurring', id: item.id, patch: patch });
        UI.status(patch.label + ' updated');
      },
      onDelete: function () {
        UI.message('Remove this repeating item?', 'It stops appearing in what is still to come.', true, {
          label: 'Remove',
          onClick: function () {
            dispatch({ t: 'deleteRecurring', id: item.id });
            UI.status((item.label || 'Item') + ' removed');
          },
        });
      },
    });
  }

  // -------------------------------------------------------------------------
  // Logging repeating items on their day
  // -------------------------------------------------------------------------
  //
  // A recurring item used to be a reminder only: the money reached the ledger
  // when somebody pressed Log it. Asked for outright, that is now automatic —
  // on its day each month a repeating item writes itself in, income adding and
  // bills taking away.
  //
  // Three things keep it honest. It writes nothing it has not been told to:
  // every entry comes from an item already on the Recurring page. It cannot
  // double up, because `markRecurringLogged` records the month and refuses a
  // month it already holds. And it never writes silently — each run says what
  // it added, and the entries are ordinary rows you can edit or delete.

  var AUTO_LOG_SWEEP = 10 * 60 * 1000;

  /** Mirrors the bundle's own cadence rule, so what logs itself matches exactly
   *  what the Recurring page was showing as due. Yearly firing in September is
   *  the bundle's rule, not a choice made here. */
  function cadenceAppliesTo(rec, month) {
    var c = rec.cadence;
    if (c === 'Monthly' || c === 'Every 2 weeks') return true;
    var n = Number(month.slice(5, 7));
    if (c === 'Quarterly') return n % 3 === 0;
    return n === 9;
  }

  function daysInMonth(month) {
    var parts = month.split('-').map(Number);
    return new Date(parts[0], parts[1], 0).getDate();
  }

  function money(n) {
    return (
      (n < 0 ? '-' : '+') +
      '$' +
      Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    );
  }

  /** Writes every repeating item whose day has arrived this month and which has
   *  not been logged yet. Safe to call as often as you like. */
  function autoLogDue(appDispatch) {
    if (appDispatch) dispatch = appDispatch;
    var state = latestState;
    if (!state || !dispatch || applyingRemote || signingOut) return 0;
    if (!Array.isArray(state.recurring) || !state.recurring.length) return 0;

    // The real clock, not state.today — a tab left open overnight still has
    // yesterday's date stored, and the day arriving is the whole point.
    var now = new Date();
    var month = thisMonth();
    var dayNow = now.getDate();
    var added = [];

    state.recurring.forEach(function (rec) {
      if (!rec || !rec.id) return;
      if (!cadenceAppliesTo(rec, month)) return;
      if ((rec.loggedMonths || []).indexOf(month) !== -1) return;

      var day = Math.min(Math.max(1, Math.round(Number(rec.day) || 1)), daysInMonth(month));
      if (day > dayNow) return;

      var amount = Number(rec.amount) || 0;
      if (!amount) return;
      var signed = rec.kind === 'income' ? Math.abs(amount) : -Math.abs(amount);
      var label = String(rec.label || 'Repeating item').split(' — ')[0];

      dispatch({
        t: 'addTx',
        tx: {
          date: month + '-' + String(day).padStart(2, '0'),
          merchant: label,
          categoryId: rec.categoryId || null,
          accountId: rec.accountId || null,
          memberId: rec.memberId || null,
          amount: signed,
          reviewed: true,
          autoLogged: true,
        },
      });
      dispatch({ t: 'markRecurringLogged', id: rec.id, month: month, txId: '' });
      added.push(label + ' ' + money(signed));
    });

    if (added.length) {
      UI.status(
        (added.length === 1 ? 'Logged ' : 'Logged ' + added.length + ' repeating items — ') +
          added.join(', '),
      );
    }
    return added.length;
  }

  // -------------------------------------------------------------------------
  // Pulling a price
  // -------------------------------------------------------------------------

  /** SGX codes are three characters and need a .SI suffix to be found, and the
   *  letter O in O39 is routinely typed as a zero — this ledger has the OCBC
   *  holding stored as "039". Rather than correct someone's data behind their
   *  back, the lookup simply tries the sensible variants and reports which one
   *  answered. */
  function tickerVariants(raw) {
    var t = String(raw || '').trim().toUpperCase();
    if (!t) return [];
    var out = [t];
    if (!/\./.test(t)) out.push(t + '.SI');
    if (/^0[A-Z0-9]{2}$/.test(t)) out.push('O' + t.slice(1) + '.SI');
    if (/^O[A-Z0-9]{2}$/.test(t)) out.push('0' + t.slice(1) + '.SI');
    return out.filter(function (x, i, a) { return a.indexOf(x) === i; });
  }

  /** Fetch today's price and write it as the holding's value.
   *
   *  The price comes from the Edge Function, never the page: the quote keys
   *  live there, and a browser calling a price API directly would put them in
   *  front of anyone who opened the console.
   */
  async function pullPrice(appDispatch, holding) {
    if (appDispatch) dispatch = appDispatch;
    if (!holding || !dispatch) return;

    var units = Number(holding.units) || 0;
    if (units <= 0) {
      UI.status('That holding has no units, so a price cannot be turned into a value');
      return;
    }
    if (!sb) {
      UI.status('Sign in to look up a price');
      return;
    }

    var tried = tickerVariants(holding.ticker);
    if (!tried.length) {
      UI.status('That holding has no ticker to look up');
      return;
    }

    UI.status('Looking up ' + tried[0] + '…');

    for (var i = 0; i < tried.length; i += 1) {
      var quote = null;
      try {
        var res = await sb.functions.invoke('assistant', {
          body: { task: 'quote', symbol: tried[i] },
        });
        // A rejected call is not a missing price. Saying "check the ticker"
        // when the function has simply not been redeployed blames your data for
        // something it did not do.
        if (res && res.error) {
          console.error('[huat] quote call rejected', res.error);
          UI.status('The price service rejected the request — the assistant function may need redeploying');
          return;
        }
        quote = res && res.data && res.data.quote;
      } catch (err) {
        console.error('[huat] price lookup failed', err);
        UI.status('The price lookup could not be reached');
        return;
      }

      if (quote && typeof quote.price === 'number') {
        var value = Math.round(quote.price * units * 100) / 100;
        dispatch({ t: 'markValue', id: holding.id, value: value });
        UI.status(
          (quote.name || tried[i]) + ' at ' +
            (quote.currency ? quote.currency + ' ' : '') + quote.price +
            ' a unit — ' + units + ' units marked at ' + money(value).replace('+', ''),
        );
        return;
      }
    }

    // Say what was tried. "No price found" on its own invites the question this
    // answers: did it even look for the right thing?
    UI.status('No price found for ' + tried.join(' or ') + '. Check the ticker.');
  }

  // -------------------------------------------------------------------------
  // Editing a holding
  // -------------------------------------------------------------------------

  function openHolding(appDispatch, h) {
    if (appDispatch) dispatch = appDispatch;
    var state = latestState || freshState();
    if (!h || !dispatch) return;

    UI.holding({
      holding: h,
      accounts: (state.accounts || []).map(function (a) {
        return { id: a.id, label: a.label };
      }),
      members: (state.members || []).map(function (m) {
        return { id: m.id, name: m.name };
      }),
      onSave: function (patch) {
        dispatch({ t: 'updateHolding', id: h.id, patch: patch });
        UI.status(patch.ticker + ' updated');
      },
      onDelete: function () {
        UI.message('Remove this holding?', 'Its dividends stay in the ledger.', true, {
          label: 'Remove',
          onClick: function () {
            dispatch({ t: 'deleteHolding', id: h.id });
            UI.status((h.ticker || 'Holding') + ' removed');
          },
        });
      },
    });
  }

  // -------------------------------------------------------------------------
  // Pulling dividends
  // -------------------------------------------------------------------------

  /** Fetch what a share paid, work out what that came to on the units held, and
   *  offer to log it.
   *
   *  It asks first and logs nothing on its own. A price is one number you can
   *  see and correct on the row; this writes several dated entries into the
   *  ledger at once, and a wrong one is tedious to find later.
   */
  async function pullDividends(appDispatch, h) {
    if (appDispatch) dispatch = appDispatch;
    var state = latestState || freshState();
    if (!h || !dispatch) return;

    var units = Number(h.units) || 0;
    if (units <= 0) {
      UI.status('That holding has no units, so a payout cannot be worked out');
      return;
    }
    if (!sb) {
      UI.status('Sign in to look up dividends');
      return;
    }

    var tried = tickerVariants(h.ticker);
    if (!tried.length) {
      UI.status('That holding has no ticker to look up');
      return;
    }

    UI.status('Looking up dividends for ' + tried[0] + '…');

    var found = null;
    for (var i = 0; i < tried.length && !found; i += 1) {
      try {
        var res = await sb.functions.invoke('assistant', {
          body: { task: 'dividends', symbol: tried[i], range: '5y' },
        });
        if (res && res.error) {
          console.error('[huat] dividend call rejected', res.error);
          UI.status('The dividend service rejected the request — the assistant function may need redeploying');
          return;
        }
        var d = res && res.data;
        if (d && Array.isArray(d.dividends) && d.dividends.length) found = d;
      } catch (err) {
        console.error('[huat] dividend lookup failed', err);
        UI.status('The dividend lookup could not be reached');
        return;
      }
    }

    if (!found) {
      UI.status('No dividends found for ' + tried.join(' or '));
      return;
    }

    // Anything already recorded for this holding on that date is left alone.
    // Pressing the button twice should not pay you twice.
    var already = {};
    (state.dividends || []).forEach(function (x) {
      if (x.holdingId === h.id) already[String(x.date)] = true;
    });

    var fresh = found.dividends.filter(function (x) {
      return !already[x.date];
    });

    if (!fresh.length) {
      UI.status('Every dividend ' + found.symbol + ' has paid is already logged');
      return;
    }

    var total = 0;
    var lines = fresh.map(function (x) {
      var paid = Math.round(x.amountPerUnit * units * 100) / 100;
      total += paid;
      return x.date + ' · ' + x.amountPerUnit + ' a unit × ' + units + ' = ' + money(paid).replace('+', '');
    });
    total = Math.round(total * 100) / 100;

    UI.message(
      'Log ' + fresh.length + (fresh.length === 1 ? ' dividend' : ' dividends') + ' for ' + (found.name || found.symbol) + '?',
      lines.join('\n') +
        '\n\nTotal ' + money(total).replace('+', '') +
        (found.currency ? ' in ' + found.currency : '') +
        '. They are logged as cash, which does not change what the holding is ' +
        'worth — open one and tick reinvested if it was.',
      true,
      {
        label: 'Log them',
        onClick: function () {
          fresh.forEach(function (x) {
            dispatch({
              t: 'addDividend',
              dividend: {
                holdingId: h.id,
                date: x.date,
                amount: Math.round(x.amountPerUnit * units * 100) / 100,
                reinvest: false,
                memberId: h.memberId || null,
              },
            });
          });
          UI.status(
            fresh.length + (fresh.length === 1 ? ' dividend' : ' dividends') +
              ' logged · ' + money(total).replace('+', ''),
          );
        },
      },
    );
  }

  // -------------------------------------------------------------------------
  // Salary
  // -------------------------------------------------------------------------

  /** A salary is just a repeating item that pays in, so this invents no second
   *  mechanism — it fills the same form in with sensible answers and files the
   *  result under Recurring, where the sweep then logs it on its day each month
   *  without being asked. */
  function setupSalary(appDispatch) {
    if (appDispatch) dispatch = appDispatch;
    var state = latestState || freshState();
    if (!dispatch) return;

    // Already have income coming in? Edit it rather than stack another on top.
    var income = (state.recurring || []).filter(function (r) { return r.kind === 'income'; });
    if (income.length) {
      income.sort(function (a, b) { return Math.abs(b.amount) - Math.abs(a.amount); });
      openRecurring(dispatch, income[0]);
      return;
    }

    var groupOf = {};
    (state.groups || []).forEach(function (g) { groupOf[g.id] = g.label; });

    var account = (state.accounts || []).find(function (a) { return a.spendable; }) ||
                  (state.accounts || [])[0] || null;
    var paycheck = (state.categories || []).find(function (c) {
      return c.groupId === 'income' && /pay|salar/i.test(c.label);
    }) || (state.categories || []).find(function (c) { return c.groupId === 'income'; });

    UI.recurring({
      title: 'Set up your salary',
      hideDelete: true,
      item: {
        label: 'Salary',
        amount: 0,
        day: 25,
        cadence: 'Monthly',
        kind: 'income',
        categoryId: paycheck ? paycheck.id : null,
        accountId: account ? account.id : null,
        memberId: (state.session && state.session.memberId) ||
                  ((state.members || [])[0] || {}).id || null,
      },
      cadences: CADENCES,
      categories: (state.categories || []).map(function (c) {
        return { id: c.id, label: c.label, group: groupOf[c.groupId] };
      }),
      accounts: (state.accounts || []).map(function (a) {
        return { id: a.id, label: a.label };
      }),
      members: (state.members || []).map(function (m) {
        return { id: m.id, name: m.name };
      }),
      onSave: function (patch) {
        dispatch({
          t: 'addRecurring',
          rec: {
            label: patch.label,
            day: patch.day,
            amount: Math.abs(patch.amount),
            accountId: patch.accountId,
            memberId: patch.memberId,
            cadence: patch.cadence,
            categoryId: patch.categoryId,
            remindLead: 3,
            remindOn: true,
            kind: 'income',
          },
        });
        UI.status(patch.label + ' set for the ' + patch.day + ' of each month');
        // If the day has already gone by this month, log it now rather than
        // leaving the month looking empty until the next one comes round.
        window.setTimeout(function () { autoLogDue(); }, 60);
      },
      onDelete: function () {},
    });
  }

  // -------------------------------------------------------------------------
  // Removing an account
  // -------------------------------------------------------------------------

  /** The reducer had no deleteAccount case at all, so a typo or a closed
   *  account sat on the list and in net worth permanently. */
  function removeAccount(appDispatch, account) {
    if (appDispatch) dispatch = appDispatch;
    var state = latestState || freshState();
    if (!account) return;

    var txs = (state.transactions || []).filter(function (t) {
      return t.accountId === account.id;
    }).length;
    var recs = (state.recurring || []).filter(function (r) {
      return r.accountId === account.id;
    }).length;

    // Say exactly what is attached before it goes. The entries themselves are
    // kept — their amounts are money that actually moved, and removing them
    // would change every total on the ledger — so they are only detached.
    var detail = 'It stops counting towards net worth.';
    var parts = [];
    if (txs) parts.push(txs + (txs === 1 ? ' entry' : ' entries'));
    if (recs) parts.push(recs + (recs === 1 ? ' repeating item' : ' repeating items'));
    if (parts.length) {
      detail =
        parts.join(' and ') +
        ' ' +
        (txs + recs === 1 ? 'is' : 'are') +
        ' filed under it. They stay in the ledger with their amounts intact and' +
        ' simply lose the account. It stops counting towards net worth.';
    }

    var balance = Number(account.balance) || 0;
    if (balance) {
      detail +=
        ' Its balance of ' +
        (balance < 0 ? '-' : '') +
        '$' +
        Math.abs(balance).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) +
        ' goes with it.';
    }

    UI.message('Remove ' + (account.label || 'this account') + '?', detail, true, {
      label: 'Remove',
      onClick: function () {
        dispatch({ t: 'deleteAccount', id: account.id });
        UI.status((account.label || 'Account') + ' removed');
      },
    });
  }

  // -------------------------------------------------------------------------
  // Editing a transaction
  // -------------------------------------------------------------------------

  /** The reducer has always had updateTx, but the only thing that called it was
   *  the category chip in the table. Everything else about an entry — a typo in
   *  the name, the wrong amount, the wrong date, the wrong account, the wrong
   *  person, or money logged in the wrong direction — could only be fixed by
   *  deleting the row and typing it again, which loses its thread. */
  function openTransaction(appDispatch, tx) {
    if (appDispatch) dispatch = appDispatch;
    var state = latestState || freshState();
    if (!tx) return;

    var groupOf = {};
    (state.groups || []).forEach(function (g) {
      groupOf[g.id] = g.label;
    });

    UI.transaction({
      tx: tx,
      categories: (state.categories || []).map(function (c) {
        return { id: c.id, label: c.label, group: groupOf[c.groupId] };
      }),
      accounts: (state.accounts || []).map(function (a) {
        return { id: a.id, label: a.label };
      }),
      members: (state.members || []).map(function (m) {
        return { id: m.id, name: m.name };
      }),
      onSave: function (patch) {
        // An entry that was flagged for review because it had no category has
        // been looked at by the time it is saved from here, so give it one.
        if (patch.categoryId) patch.reviewed = true;
        dispatch({ t: 'updateTx', id: tx.id, patch: patch });
        UI.status(patch.merchant + ' updated');
      },
      onDelete: function () {
        UI.message('Delete this entry?', 'It is removed from the ledger for everyone.', true, {
          label: 'Delete',
          onClick: function () {
            dispatch({ t: 'deleteTx', id: tx.id });
            UI.status((tx.merchant || 'Entry') + ' deleted');
          },
        });
      },
    });
  }

  // -------------------------------------------------------------------------
  // "This repeats" on a one-off entry
  // -------------------------------------------------------------------------
  //
  // The composer has always had a recurring mode, but only reachable from the
  // Recurring page. Logging a salary meant typing it twice: once as the entry,
  // once as the repeating item. A tick box on the entry form does both.
  //
  // The box is read from the DOM at save time rather than held in a variable
  // here. The composer is React's, so it is not ours to add state to — and a
  // flag of our own would survive a cancelled entry and quietly repeat the
  // next one. The checkbox is unmounted with the form, so it cannot go stale.

  function repeatRequested() {
    var box = document.querySelector('input[data-hh-repeat]');
    return !!(box && box.checked);
  }

  /** Called after the composer saves a one-off entry. */
  function maybeRepeat(appDispatch, entry) {
    if (appDispatch) dispatch = appDispatch;
    if (!repeatRequested() || !entry) return;

    var amount = Number(entry.amount) || 0;
    if (!amount) return;

    // Day of the month the entry happened on; that is when it will repeat.
    var day = 1;
    var m = /^\d{4}-\d{2}-(\d{2})$/.exec(String(entry.date || ''));
    if (m) day = Math.min(31, Math.max(1, parseInt(m[1], 10)));

    dispatch({
      t: 'addRecurring',
      rec: {
        label: entry.label || 'Repeating item',
        day: day,
        amount: Math.abs(amount),
        accountId: entry.accountId || null,
        memberId: entry.memberId || null,
        cadence: 'Monthly',
        categoryId: entry.categoryId || null,
        remindLead: 3,
        remindOn: true,
        kind: amount > 0 ? 'income' : 'bill',
      },
    });

    UI.status(
      (entry.label || 'It') + ' will repeat monthly on the ' + day + ' — edit it under Recurring',
    );
  }

  // -------------------------------------------------------------------------
  // Wiring
  // -------------------------------------------------------------------------

  /** Called from the bundle's save effect on every state change. */
  function onState(state, appDispatch) {
    latestState = state;
    dispatch = appDispatch || dispatch;

    if (!started) {
      started = true;
      start();
      // The first state is the one just loaded, and a sync may still be on its
      // way in. Sweeping immediately could log against a ledger that is about
      // to be replaced, so wait for it to settle, then keep a slow heartbeat so
      // a tab left open still catches the day turning over.
      window.setTimeout(function () {
        autoLogDue();
      }, 1500);
      window.setInterval(function () {
        autoLogDue();
      }, AUTO_LOG_SWEEP);
      return;
    }

    if (applyingRemote || signingOut) return;

    // Idempotent: anything already logged for this month is skipped, so the
    // dispatches this makes settle after one extra pass.
    autoLogDue();

    if (sb && user) {
      writeMeta({ localChangedAt: new Date().toISOString() });
      schedulePush();
      // Mirror into the household on the same debounce as the personal ledger,
      // so the two never drift apart.
      if (household) {
        window.clearTimeout(sharedPushTimer);
        sharedPushTimer = window.setTimeout(function () {
          pushShared(latestState).catch(function (err) {
            console.error('[household] push failed', err);
          });
        }, PUSH_DEBOUNCE);
      }
    }
  }

  async function adoptSession(session) {
    user = (session && session.user) || null;
    if (!user) return;

    var remote = null;
    try {
      remote = await pull();
    } catch (err) {
      console.error('[sync] initial pull failed', err);
    }

    if (remote && remote.state) {
      var adopted = rehydrate(remote.state);
      if (!adopted.session) {
        adopted.session = { memberId: ME, email: accountEmail(), name: meName(adopted) };
      }
      applyState(adopted, true);
      latestState = adopted;
      writeMeta({ syncedAt: remote.updatedAt, localChangedAt: null, accountId: user.id });
      UI.status('Ledger loaded');
    } else {
      // A brand-new account has no ledger yet; seed the owner slot from
      // whatever the identity provider told us about them.
      var p = profileFromAuth() || { name: 'You', email: null };
      var base = latestState && latestState.session ? latestState : freshState();
      var next = withIdentity(base, p);
      next.session = { memberId: ME, email: p.email, name: p.name };
      applyState(next);
      latestState = next;
      writeMeta({ accountId: user.id });
      await pushNow();
    }

    watchRemote();

    // Fold in the household this account has joined. A pending invitation is
    // only offered, never accepted for them.
    try {
      await loadHousehold();
      if (household) {
        var merged = await mergeHousehold(latestState || freshState());
        applyState(merged);
        latestState = merged;
        watchHousehold();
        await pushShared(merged);
      } else {
        await checkInvitations();
      }
    } catch (err) {
      console.error('[household] setup failed', err);
    }
  }

  async function start() {
    watchOverlays();
    console.info('[huat] boot ' + versionLabel() + ' · supabase ' + (sb ? 'configured' : 'NOT configured'));
    if (!sb) {
      UI.status('No account — saved in this browser');
      return;
    }

    try {
      var res = await sb.auth.getSession();
      if (res.data && res.data.session) await adoptSession(res.data.session);
    } catch (err) {
      console.error('[auth] session lookup failed', err);
    }

    // Covers the redirect back from Google and the magic-link landing.
    sb.auth.onAuthStateChange(function (event, session) {
      if (event === 'SIGNED_IN' && session && (!user || user.id !== session.user.id)) {
        adoptSession(session);
      } else if (event === 'SIGNED_OUT') {
        user = null;
        unwatchRemote();
      }
    });
  }

  function versionLabel() {
    return 'v1.1.0 · manual';
  }

  // -------------------------------------------------------------------------
  // Clearing what the prototype left behind
  // -------------------------------------------------------------------------

  // 1.0.0 shipped with a demo ledger under the v1 key. The key is versioned so
  // that data is never read again, and removed so it is not merely orphaned.
  try {
    LEGACY_KEYS.forEach(function (k) {
      localStorage.removeItem(k);
    });
  } catch (e) {
    /* nothing to clear */
  }

  window.__hh = {
    // state
    today: todayISO,
    months: function () {
      return [thisMonth()];
    },
    freshState: freshState,
    rehydrate: rehydrate,
    onState: onState,
    storeKey: STORE_KEY,
    versionLabel: versionLabel,

    // partner awareness, all state-first
    hasPartner: hasPartner,
    meName: meName,
    partnerName: partnerName,
    notePlaceholder: notePlaceholder,
    wroteSuffix: wroteSuffix,
    wroteNote: wroteNote,
    spendParts: spendParts,
    paidRows: paidRows,
    splitOptions: splitOptions,
    fundingSplit: fundingSplit,

    // actions
    googleSignIn: googleSignIn,
    emailSignIn: emailSignIn,
    localSignIn: localSignIn,
    signOut: signOut,
    openProfile: openProfile,
    openSharing: openSharing,
    openCategories: openCategories,
    openSettings: openSettings,
    openRecurring: openRecurring,
    maybeRepeat: maybeRepeat,
    editTransaction: openTransaction,
    removeAccount: removeAccount,
    setupSalary: setupSalary,
    pullPrice: pullPrice,
    pullDividends: pullDividends,
    editHolding: openHolding,
    autoLogDue: autoLogDue,
    deleteSelected: deleteSelected,
    openAssistant: openAssistant,

    // asset path, so the patched bundle does not hardcode it
    logo: './huat-cat.png',
  };
})();
