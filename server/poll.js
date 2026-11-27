// marc5us Push-Dienst
// Bedient drei Firebase-Projekte:
//   marc5us-75fcb    -> Secret SERVICE_ACCOUNT_JSON
//   marc5us-massagen -> Secret SERVICE_ACCOUNT_MASSAGEN
//   marc5us-schule   -> Secret SERVICE_ACCOUNT_SCHULE (eigenes Modul schule.js)
const admin = require('firebase-admin');
const crypto = require('crypto');

const fis = admin.initializeApp({
  credential: admin.credential.cert(JSON.parse(process.env.SERVICE_ACCOUNT_JSON)),
  databaseURL: 'https://marc5us-75fcb-default-rtdb.europe-west1.firebasedatabase.app'
}, 'fis');

const massagen = admin.initializeApp({
  credential: admin.credential.cert(JSON.parse(process.env.SERVICE_ACCOUNT_MASSAGEN)),
  databaseURL: 'https://marc5us-massagen-default-rtdb.europe-west1.firebasedatabase.app'
}, 'massagen');

const DEAD = /registration-token-not-registered|invalid-registration-token/;
const sha1 = s => crypto.createHash('sha1').update(String(s)).digest('hex');

// =====================================================================
// PROJEKT marc5us-75fcb
// =====================================================================
const db = fis.database();
const fmsg = fis.messaging();
const ADMIN_UIDS = ['IATfMFsAh6QIpNR6KmyuqCABmI53', 'RuuPV3CgKrT46TuxFybCvGvkwbv2'];
const ADMIN_NAME = 'Marc Chmelnizki';

async function send(uid, title, body) {
  try {
    const snap = await db.ref('pushTokens/' + uid).get();
    const tokens = Object.keys(snap.val() || {});
    if (!tokens.length) { console.log('Keine Push-Tokens für', uid); return; }
    const res = await fmsg.sendEachForMulticast({ tokens, notification: { title, body },
      webpush: { notification: { icon: '/icons/icon-192.png', badge: '/icons/icon-192.png' }, fcmOptions: { link: '/' } } });
    console.log('Push an', uid, 'ok:', res.successCount, 'Fehler:', res.failureCount, res.responses.filter(r => !r.success).map(r => r.error?.code).join(',') || '-');
    await Promise.all(res.responses.map((r, i) => (!r.success && DEAD.test(r.error?.code || ''))
      ? db.ref(`pushTokens/${uid}/${tokens[i]}`).remove() : null));
  } catch (e) { console.error('Push-Fehler', uid, e.message); }
}

// Outbox: Nachrichten aus dem Admin- und Kundenbereich (Text, Tests, Ankunft/ETA)
async function deliver(uid, title, body) {
  try {
    const snap = await db.ref('pushTokens/' + uid).get();
    const tokens = Object.keys(snap.val() || {});
    if (!tokens.length) return 0;
    const res = await fmsg.sendEachForMulticast({ tokens, notification: { title, body },
      webpush: { notification: { icon: '/icons/icon-192.png', badge: '/icons/icon-192.png' }, fcmOptions: { link: '/' } } });
    await Promise.all(res.responses.map((r, i) => (!r.success && DEAD.test(r.error?.code || ''))
      ? db.ref(`pushTokens/${uid}/${tokens[i]}`).remove() : null));
    return res.successCount;
  } catch (e) { console.error('Push-Fehler', uid, e.message); return 0; }
}

async function processOutbox() {
  const snap = await db.ref('outbox').limitToLast(200).get();
  const items = snap.val() || {};
  for (const [id, m] of Object.entries(items)) {
    if (!m || m.sent) continue;
    if (m.sendAt && m.sendAt > Date.now()) continue;           // geplant, noch nicht fällig
    const fresh = (m.ts || 0) > Date.now() - 10 * 60e3;
    if (!fresh && !m.sendAt) {                                 // alte Einträge nur abhaken
      await db.ref('outbox/' + id).update({ sent: true, result: { sent: 0 } });
      continue;
    }
    const claim = await db.ref('outbox/' + id + '/sent').transaction(c => c ? undefined : true);
    if (!claim.committed) continue;

    let title = m.title || 'marc5us', body = m.body || '';
    if (m.type === 'eta') { title = '🚗 Komme gleich'; body = 'Marc ist unterwegs und kommt in Kürze.'; }
    if (m.type === 'arrived') { title = '📍 Angekommen'; body = 'Marc ist angekommen.'; }

    let targets = [];
    if (m.audience === 'admin') targets = ADMIN_UIDS;
    else if (m.audience === 'self' || m.audience === 'client') targets = m.code ? [m.code] : [];
    else if (m.audience === 'all') targets = Object.keys((await db.ref('clients').get()).val() || {});

    let count = 0;
    for (const uid of targets) count += await deliver(uid, title, body);
    await db.ref('outbox/' + id).update({ result: { sent: count }, error: null });
    console.log('Outbox', id, 'an', targets.length, 'Empfänger, erreicht:', count);
  }
}

const pick = t => ({ s: t.tripStatus || '', d: String(t.delayMinutes ?? 0) });

async function runFis() {
  const [clientsSnap, reqSnap, testSnap, stateSnap] = await Promise.all([
    db.ref('clients').get(), db.ref('requests').get(), db.ref('pushTests').get(), db.ref('serverState').get()]);
  const clients = clientsSnap.val() || {}, requests = reqSnap.val() || {}, tests = testSnap.val() || {};
  const old = stateSnap.val(), first = !old;
  const oldTrips = (old && old.trips) || {}, oldReq = (old && old.requests) || {};
  const st = { trips: {}, requests: {} }, jobs = [];
  console.log('fis Lauf: Kunden', Object.keys(clients).length, 'erster Lauf:', first);

  // Fahrten
  for (const [uid, c] of Object.entries(clients)) {
    for (const [key, t] of Object.entries(c.trips || {})) {
      const now = pick(t);
      (st.trips[uid] = st.trips[uid] || {})[key] = now;
      const prev = (oldTrips[uid] || {})[key];
      if (first || !prev) continue;
      if (prev.s === now.s && prev.d === now.d) continue;
      if (now.s === 'cancelled') {
        if (prev.s !== 'cancelled') {
          jobs.push(send(uid, 'Fahrt abgesagt', `Storniert um ${t.cancelledAtFormatted || ''} von ${t.cancelledBy || ADMIN_NAME}`));
          if (t.cancelledBy !== ADMIN_NAME) ADMIN_UIDS.forEach(a => jobs.push(send(a, 'Fahrt storniert', `${uid} hat storniert`)));
        }
        continue;
      }
      if (now.s !== 'active') continue;
      const d = parseInt(t.delayMinutes) || 0;
      jobs.push(send(uid, 'marc5us – Fahrtupdate', d > 0 ? `Leichte Verspätung: +${d} Min.` : d < 0 ? `${d} Min. früher` : 'Pünktlich'));
    }
  }

  // Fahrtanfragen
  for (const [id, r] of Object.entries(requests)) {
    st.requests[id] = r.status || '';
    if (first) continue;
    if (!(id in oldReq)) { ADMIN_UIDS.forEach(a => jobs.push(send(a, 'Neue Fahrtanfrage', `${r.clientName || 'Kunde'}: ${r.destAddr || ''}`))); continue; }
    if (oldReq[id] !== r.status && r.status !== 'pending' && r.code)
      jobs.push(send(r.code, 'Fahrtanfrage', r.status === 'accepted' ? 'Deine Fahrt wurde angenommen.' : 'Deine Anfrage wurde abgelehnt.'));
  }

  // Test-Button (Einträge älter als 1 Stunde werden verworfen)
  for (const [uid, entries] of Object.entries(tests)) {
    for (const [id, v] of Object.entries(entries || {})) {
      if ((v && v.ts || 0) > Date.now() - 3600000) jobs.push(send(uid, 'marc5us – Server-Test', 'Push-Benachrichtigungen funktionieren.'));
      jobs.push(db.ref(`pushTests/${uid}/${id}`).remove());
    }
  }

  // Stand zuerst speichern, damit ein Abbruch beim Versand nicht zu Wiederholungen führt
  await db.ref('serverState').set(st);
  await Promise.all(jobs);
  console.log('fis geprüft, Aktionen:', jobs.length, 'Stand:', JSON.stringify(st.trips).slice(0, 300));
}

// =====================================================================
// PROJEKT marc5us-massagen
// =====================================================================
const mdb = massagen.database();
const mmsg = massagen.messaging();
const M_ADMIN_UIDS = ['yhucvoa4VRYdoMdwrYl4k0AnrfG2', 'hik785QiB1YDSG4YvcwNHvGK7LQ2'];

const toList = v => (Array.isArray(v) ? v : Object.values(v || {}));

// "2026-11-10T14:00" (deutsche Ortszeit) in einen echten Zeitpunkt umrechnen.
// Gibt null zurück, wenn das Datum ungültig ist.
function parseBerlin(s) {
  try {
    const guess = new Date(String(s).slice(0, 16) + ':00Z');
    if (isNaN(guess)) return null;
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Berlin', hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(guess);
    const g = Object.fromEntries(parts.map(p => [p.type, p.value]));
    const asBerlin = Date.UTC(+g.year, +g.month - 1, +g.day, +g.hour, +g.minute);
    return new Date(guess.getTime() - (asBerlin - guess.getTime()));
  } catch (e) { return null; }
}
function fmtBerlin(s) {
  const d = parseBerlin(s);
  return d ? d.toLocaleString('de-DE', { timeZone: 'Europe/Berlin', weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : String(s);
}

// Eventname als Zusatz, z. B. ' · Sommerfest'
const evTxt = a => (a && a.eventName ? ' · ' + a.eventName : '');

// Markiert einen Schlüssel einmalig. Gibt false zurück, wenn er schon verarbeitet wurde.
async function claimOnce(key) {
  const r = await mdb.ref('pushSent/' + key).transaction(cur => cur ? undefined : { ts: Date.now() });
  return r.committed;
}

// Data-only-Nachricht, die der Service Worker (firebase-messaging-sw.js) anzeigt.
// once = true: identischer Inhalt an denselben Empfänger wird nur einmal gesendet.
// Ein Gerät kann unter mehreren Konten stehen (Abmelden hat nicht geklappt). Zugestellt wird
// nur an das Konto, das den Token zuletzt registriert hat.
async function tokenOwners() {
  const snap = await mdb.ref('push_tokens').get();
  const owners = {};
  Object.entries(snap.val() || {}).forEach(([uid, tokens]) => {
    Object.values(tokens || {}).forEach(v => {
      if (!v || !v.token) return;
      const t = String(v.updated || '');
      const cur = owners[v.token];
      if (!cur || t > cur.t) owners[v.token] = { uid, t };
    });
  });
  return owners;
}

async function mSend(uid, title, body, url = '/', once = true) {
  try {
    if (once) {
      const key = sha1(uid + '|' + title + '|' + body);
      if (!(await claimOnce('c_' + key))) return;
    }
    const snap = await mdb.ref('push_tokens/' + uid).get();
    const owners = await tokenOwners();
    const entries = Object.entries(snap.val() || {})
      .filter(([, v]) => v && v.token && owners[v.token] && owners[v.token].uid === uid);
    if (!entries.length) return;
    const res = await mmsg.sendEachForMulticast({
      tokens: entries.map(([, v]) => v.token),
      data: { title, body, url, tag: 'marc5us' },
      webpush: { headers: { Urgency: 'high' }, fcmOptions: { link: url } }
    });
    console.log('Massagen-Push an', uid, 'ok:', res.successCount, 'Fehler:', res.failureCount, res.responses.filter(r => !r.success).map(r => r.error?.code).join(',') || '-');
    await Promise.all(res.responses.map((r, i) => (!r.success && DEAD.test(r.error?.code || ''))
      ? mdb.ref(`push_tokens/${uid}/${entries[i][0]}`).remove() : null));
  } catch (e) { console.error('Massagen Push-Fehler', uid, e.message); }
}

async function runMassagen() {
  const [clientsSnap, msgSnap, uidSnap, reqSnap, regSnap, fbSnap, accSnap, revSnap, stateSnap] = await Promise.all([
    mdb.ref('massage_clients').get(), mdb.ref('client_messages').get(), mdb.ref('client_uids').get(),
    mdb.ref('push_requests').get(), mdb.ref('registration_requests').get(), mdb.ref('client_feedback').get(),
    mdb.ref('account_changes').limitToLast(200).get(), mdb.ref('massage_reviews').get(), mdb.ref('pushState').get()]);
  const accChanges = accSnap.val() || {};
  const reviews = revSnap.val() || {};
  const clients = clientsSnap.val() || {};
  const messages = msgSnap.val() || {};
  const regs = regSnap.val() || {};
  const feedback = fbSnap.val() || {};
  const uidsByClient = {};
  Object.entries(uidSnap.val() || {}).forEach(([uid, key]) => { (uidsByClient[key] = uidsByClient[key] || []).push(uid); });
  const old = stateSnap.val(), first = !old;
  const state = { lastMsg: '', appts: {}, accounts: {} };
  const jobs = [];
  const toAdmins = (title, body) => M_ADMIN_UIDS.forEach(u => jobs.push(mSend(u, title, body, '/', false)));
  const toClient = (key, title, body) => (uidsByClient[key] || []).forEach(u => jobs.push(mSend(u, title, body)));

  // 1) Neue Nachrichten: jede Nachricht genau einmal, Schlüssel = Datenbank-ID.
  //    Alte Nachrichten (älter als 15 Min.) und der erste Lauf werden nur markiert.
  for (const [id, m] of Object.entries(messages)) {
    if (!m || !m.timestamp) continue;
    const ts = new Date(m.timestamp).getTime();
    const fresh = !first && !isNaN(ts) && ts > Date.now() - 15 * 60e3;
    if (!(await claimOnce('msg_' + id))) continue;
    if (!fresh) continue;
    const body = String(m.text || '').slice(0, 120);
    if (m.sender === 'admin' && m.clientKey) {
      toClient(m.clientKey, 'Neue Nachricht von Marc', body);
    } else if (m.sender === 'client') {
      toAdmins('Neue Nachricht von ' + (m.clientName || m.username || 'Kunde'), body);
    }
  }

  // 1b) Neue Registrierungen (nur Admin)
  for (const [id, r] of Object.entries(regs)) {
    if (!r) continue;
    const ts = new Date(r.timestamp).getTime();
    if (!(await claimOnce('reg_' + id))) continue;
    if (first || isNaN(ts) || ts < Date.now() - 15 * 60e3) continue;
    toAdmins('Neue Registrierung', (r.clientName || r.username || 'Jemand') + ' möchte ein Konto.');
  }

  // 1c) Neues Feedback (nur Admin)
  for (const [id, f] of Object.entries(feedback)) {
    if (!f) continue;
    const ts = new Date(f.timestamp).getTime();
    if (!(await claimOnce('fbadm_' + id))) continue;
    if (first || isNaN(ts) || ts < Date.now() - 15 * 60e3) continue;
    toAdmins('Neues Feedback', (f.clientName || f.username || 'Kunde') + ': ' + (Number(f.rating) || 0) + ' ★');
  }

  // 1c2) Neue Rezensionen (nur Admin)
  for (const [id, r] of Object.entries(reviews)) {
    if (!r) continue;
    const ts = new Date(r.timestamp).getTime();
    if (!(await claimOnce('rev_' + id))) continue;
    if (first || isNaN(ts) || ts < Date.now() - 15 * 60e3) continue;
    toAdmins('Neue Rezension', (r.clientName || r.username || 'Kunde') + ': ' + (Number(r.rating) || 0) + ' ★');
  }

  // 1d) Passwort- und E-Mail-Änderungen aus Firebase Auth (vom Client gemeldet, nur Admin)
  for (const [id, ch] of Object.entries(accChanges)) {
    if (!ch) continue;
    const ts = new Date(ch.timestamp).getTime();
    if (!(await claimOnce('acc_' + id))) continue;
    if (first || isNaN(ts) || ts < Date.now() - 15 * 60e3) continue;
    toAdmins('Kontodaten geändert', (ch.clientName || 'Kunde') + ': ' + (ch.kind || 'Konto'));
  }

  // 2) Termine und Kontodaten
  const now = Date.now();
  for (const [key, c] of Object.entries(clients)) {
    const list = toList(c.appointments);
    const prevMap = (old && old.appts && old.appts[key]) || {};
    const who = c.clientName || c.username || 'Kunde';
    state.appts[key] = {};
    list.forEach((a, i) => { if (a && a.depTime) state.appts[key][i] = { status: a.status || '', depTime: a.depTime, location: a.location || '' }; });

    // Kontodaten (Anzeigename, Benutzername, E-Mail, Passwort als Hash)
    const cur = { n: c.clientName || '', u: c.username || '', e: c.email || '', p: c.password ? sha1(c.password) : '' };
    state.accounts[key] = cur;
    const prevAcc = old && old.accounts && old.accounts[key];
    if (!first && prevAcc) {
      const changed = [];
      if (prevAcc.n !== cur.n) changed.push('Anzeigename');
      if (prevAcc.u !== cur.u) changed.push('Benutzername');
      if (prevAcc.e !== cur.e) changed.push('E-Mail-Adresse');
      if (prevAcc.p !== cur.p) changed.push('Passwort');
      if (changed.length) toAdmins('Kontodaten geändert', who + ': ' + changed.join(', '));
    }

    if (first) continue;

    // Zuordnung alter zu neuen Terminen: zuerst über die Termin-Zeit, sonst über den Platz.
    // So verschieben sich Zuordnungen nicht, wenn ein Termin gelöscht wird.
    const prevByTime = {};
    Object.values(prevMap).forEach(x => { if (x && x.depTime) prevByTime[x.depTime] = x; });
    const curTimes = new Set(list.filter(x => x && x.depTime).map(x => x.depTime));
    const used = new Set();

    list.forEach((a, i) => {
      if (!a || !a.depTime) return;
      let b = prevByTime[a.depTime];
      if (!b && prevMap[i] && !curTimes.has(prevMap[i].depTime)) b = prevMap[i];
      if (b) used.add(b.depTime);
      const where = (a.location ? ' · ' + a.location : '') + evTxt(a);
      // Wer hat die Änderung gemacht? Ab jetzt steht changedBy im Termin.
      // Ältere Einträge ohne Feld: Admin-Stornos sind markiert, Anfragen (ausstand) kommen vom Kunden.
      const by = a.changedBy || (a.cancelledBy === 'Admin' ? 'admin' : (a.status === 'ausstand' ? 'client' : 'admin'));
      const fromAdmin = by === 'admin';
      const timeChanged = !!b && a.depTime !== b.depTime;
      const placeChanged = !!b && (a.location || '') !== (b.location || '');

      if (!b) {
        // Neuer Eintrag: Anfrage vom Kunden oder direkt vom Admin angelegt
        if (!fromAdmin) toAdmins('Neue Terminanfrage von ' + who, (a.eventName ? 'für ' + a.eventName : 'Einzeltermin') + ' · ' + fmtBerlin(a.depTime) + (a.location ? ' · ' + a.location : ''));
        else if (a.status === 'aktiv') toClient(key, 'Neuer Termin', 'Am ' + fmtBerlin(a.depTime) + where);
        return;
      }

      // Status-Übergänge
      if (a.status !== b.status) {
        if (a.status === 'storniert') {
          if (fromAdmin) {
            if (b.status === 'ausstand') toClient(key, 'Terminanfrage abgelehnt', 'Dein Termin am ' + fmtBerlin(b.depTime) + ' wurde abgelehnt.');
            else toClient(key, 'Termin storniert', 'Der Termin am ' + fmtBerlin(b.depTime) + ' entfällt.');
          } else {
            toAdmins('Kunde hat storniert', who + ': Termin am ' + fmtBerlin(b.depTime));
          }
        } else if (a.status === 'aktiv' && b.status === 'ausstand') {
          if (fromAdmin) toClient(key, 'Termin bestätigt', 'Am ' + fmtBerlin(a.depTime) + where);
          else toAdmins('Kunde hat Termin geändert', who + ': ' + fmtBerlin(a.depTime) + where);
        } else if (a.status === 'ausstand' && b.status === 'aktiv') {
          if (fromAdmin) toClient(key, 'Termin geändert', 'Neu: ' + fmtBerlin(a.depTime) + where);
          else toAdmins(timeChanged ? 'Kunde verschiebt Termin' : 'Kunde ändert Termin', who + ': ' + fmtBerlin(a.depTime) + where);
        }
        return;
      }

      // Gleicher Status, aber Zeit oder Ort geändert
      if (timeChanged || placeChanged) {
        if (fromAdmin) toClient(key, 'Termin geändert', 'Neu: ' + fmtBerlin(a.depTime) + where);
        else toAdmins(timeChanged ? 'Kunde verschiebt Termin' : 'Kunde ändert Termin', who + ': ' + fmtBerlin(a.depTime) + where);
      }
    });

    // Gelöschte Termine: alter Termin ist weg und wurde keinem neuen zugeordnet (nur Admin möglich)
    Object.values(prevMap).forEach(x => {
      if (!x || !x.depTime || used.has(x.depTime) || curTimes.has(x.depTime) || x.status === 'storniert') return;
      toClient(key, 'Termin entfernt', 'Der Termin am ' + fmtBerlin(x.depTime) + ' wurde entfernt.');
    });
  }

  // 3) Erinnerungen: Kunde und Admin ca. 24 h vorher, jeder Termin nur einmal;
  //    Feedback-Bitte kurz nach dem Ende eines Termins.
  for (const [key, c] of Object.entries(clients)) {
    const who = c.clientName || c.username || 'Kunde';
    for (const a of toList(c.appointments)) {
      if (!a || a.status !== 'aktiv' || !a.depTime) continue;
      const pb = parseBerlin(a.depTime);
      if (!pb) continue;
      const digits = a.depTime.replace(/\D/g, '');
      const diff = pb.getTime() - now;
      const where = (a.location ? ' · ' + a.location : '') + evTxt(a);

      if (diff <= 25 * 3600e3 && diff >= 23 * 3600e3) {
        if (await claimOnce('rem_' + key + '_' + digits)) {
          toClient(key, 'Terminerinnerung', 'Dein Termin: ' + fmtBerlin(a.depTime) + where);
          toAdmins('Termin in 24 Stunden', who + ': ' + fmtBerlin(a.depTime) + where);
        }
      }

      const endMs = pb.getTime() + (a.duration || 60) * 60e3;
      if (!first && now > endMs && now - endMs < 72 * 3600e3) {
        const fbId = 'fb_' + key + '_' + digits;
        if (feedback[fbId] === undefined && await claimOnce('fbask_' + key + '_' + digits)) {
          toClient(key, 'Wie war deine Massage?', 'Gib uns kurz Feedback zu deinem Termin.');
        }
      }
    }
  }

  // 4) Test-Pushes aus Kundenmenü und Adminbereich (immer senden, nur an den Auslöser)
  for (const [id, r] of Object.entries(reqSnap.val() || {})) {
    if (r && r.toUid) jobs.push(mSend(r.toUid, r.title || 'marc5us Massagen', r.body || 'Test erfolgreich.', '/', false));
    jobs.push(mdb.ref('push_requests/' + id).remove());
  }

  // Stand zuerst speichern, damit ein Abbruch beim Versand nicht zu Wiederholungen führt
  await mdb.ref('pushState').set(state);
  await Promise.all(jobs);
  if (jobs.length) console.log(`marc5us-massagen: geprüft, ${jobs.length} Aktionen`);
}

// =====================================================================
// DAUERBETRIEB: reagiert sofort auf Änderungen, plus Sicherheitsnetz
// =====================================================================
process.on('unhandledRejection', e => console.error('Unbehandelt:', e));

// Bündelt schnelle Änderungen und verhindert parallele Prüfungen
const busy = {}, again = {}, timers = {};
function schedule(name, fn) {
  clearTimeout(timers[name]);
  timers[name] = setTimeout(async () => {
    if (busy[name]) { again[name] = true; return; }
    busy[name] = true;
    do {
      again[name] = false;
      try { await fn(); } catch (e) { console.error(name, 'Fehler:', e.message); }
    } while (again[name]);
    busy[name] = false;
  }, 300);
}

function listen(ref, name, fn) {
  ref.on('value', () => schedule(name, fn), e => console.error(name, 'Listener:', e.message));
}

// marc5us-75fcb
listen(db.ref('clients'), 'fis', runFis);
listen(db.ref('requests'), 'fis', runFis);
listen(db.ref('pushTests'), 'fis', runFis);
listen(db.ref('outbox').limitToLast(200), 'outbox', processOutbox);

// marc5us-massagen
listen(mdb.ref('client_messages'), 'massagen', runMassagen);
listen(mdb.ref('massage_clients'), 'massagen', runMassagen);
listen(mdb.ref('client_uids'), 'massagen', runMassagen);
listen(mdb.ref('push_requests'), 'massagen', runMassagen);
listen(mdb.ref('registration_requests'), 'massagen', runMassagen);
listen(mdb.ref('client_feedback'), 'massagen', runMassagen);
listen(mdb.ref('account_changes').limitToLast(200), 'massagen', runMassagen);
listen(mdb.ref('massage_reviews'), 'massagen', runMassagen);

// Sicherheitsnetz: Erinnerungen und Feedback-Bitte jede Minute, Fahrten alle 30 Sekunden
setInterval(() => schedule('massagen', runMassagen), 60 * 1000);
setInterval(() => schedule('fis', runFis), 30 * 1000);
setInterval(() => schedule('outbox', processOutbox), 30 * 1000);

// marc5us-schule (eigenes Modul)
try { require('./schule').start(); } catch (e) { console.error('schule konnte nicht starten:', e.message); }

console.log('marc5us Push-Dienst gestartet, wartet auf Änderungen.');
