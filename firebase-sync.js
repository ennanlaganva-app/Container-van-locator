import { initializeApp } from 'https://www.gstatic.com/firebasejs/13.1.0/firebase-app.js';
import { getAuth, createUserWithEmailAndPassword, signInWithEmailAndPassword, sendPasswordResetEmail, signOut, onAuthStateChanged } from 'https://www.gstatic.com/firebasejs/13.1.0/firebase-auth.js';
import { getFirestore, collection, doc, getDoc, getDocs, onSnapshot, setDoc, writeBatch } from 'https://www.gstatic.com/firebasejs/13.1.0/firebase-firestore.js';

const firebaseConfig = {
  apiKey: 'AIzaSyAGqOXSz6oAUV6cGFyk2YqwQirzaj9vF2E',
  authDomain: 'psacc-van-locator-sync.firebaseapp.com',
  projectId: 'psacc-van-locator-sync',
  storageBucket: 'psacc-van-locator-sync.firebasestorage.app',
  messagingSenderId: '534149404389',
  appId: '1:534149404389:web:8b90bdbe03a4cb8d94260c'
};

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);
const recordsRef = collection(db, 'sharedYardRecords');
const manifestsRef = collection(db, 'sharedYardManifests');
const historyRef = collection(db, 'sharedYardHistory');
const teamMembersRef = collection(db, 'teamMembers');
const userRolesRef = collection(db, 'userRoles');
const privateRecordFields = ['consignee', 'loadType', 'vessel', 'voyage'];
const rolesWithManifestRead = ['operations-clerk', 'field-operator', 'management', 'administrator'];
const rolesWithManifestWrite = ['operations-clerk', 'administrator'];
const allowedRoleAssignments = ['disabled', 'field-operator', 'operations-clerk', 'management', 'administrator'];
let currentUser = null;
let currentRole = '';
let stopRecords = null;
let stopManifests = null;
let stopHistory = null;
let remoteRecords = new Map();
let remoteManifests = new Map();
let remoteHistory = new Map();
let recordCache = new Map();
let manifestCache = new Map();
let historyCache = new Map();
let collectionReady = false;
let reconcileQueue = Promise.resolve();
let lastApplied = '';

const bridge = () => window.yardLocatorBridge;
const status = (value, extra = {}) => window.dispatchEvent(new CustomEvent('yardfirebase-status', { detail: { status: value, user: currentUser, role: currentRole, ...extra } }));
const stamp = value => { const time = Date.parse(value || ''); return Number.isFinite(time) ? time : 0; };
const stable = value => JSON.stringify(value);

async function recordKey(id) {
  const bytes = new TextEncoder().encode(String(id));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

function withoutManifest(record) {
  const value = { ...(record || {}) };
  for (const key of privateRecordFields) delete value[key];
  return value;
}

function manifestFrom(record) {
  return {
    id: String(record.id),
    consignee: String(record.consignee || ''),
    loadType: String(record.loadType || 'FCL'),
    vessel: String(record.vessel || ''),
    voyage: String(record.voyage || '')
  };
}

function withoutPrivateHistory(event) {
  const value = { ...(event || {}) };
  for (const key of ['consignee', 'loadType', 'vessel', 'voyage']) delete value[key];
  return value;
}

function readRecords(snapshot) {
  const result = new Map();
  snapshot.forEach(item => {
    const value = item.data();
    if (value?.id) result.set(String(value.id), { id: String(value.id), record: value.deleted ? null : value.record, deleted: !!value.deleted, updatedAt: String(value.updatedAt || '') });
  });
  return result;
}

function readManifests(snapshot) {
  const result = new Map();
  snapshot.forEach(item => {
    const value = item.data();
    if (value?.id && value.manifest) result.set(String(value.id), { id: String(value.id), manifest: value.manifest, updatedAt: String(value.updatedAt || '') });
  });
  return result;
}

function readHistory(snapshot) {
  const result = new Map();
  snapshot.forEach(item => {
    const value = item.data();
    if (value?.id && value.event) result.set(String(value.id), value.event);
  });
  return result;
}

function cloudRecord(id, entry, manifests, role) {
  if (entry?.deleted || !entry?.record) return null;
  const base = entry.record;
  const manifest = manifests.get(id)?.manifest;
  if (manifest) return { ...base, ...manifest };
  // Before the migration, consignee and vessel values are still in the old record document.
  return { ...base };
}

function mergeWorkspace(local, remoteRecordsMap, remoteManifestsMap, remoteHistoryMap, role) {
  const readOnly = role === 'management';
  const sourceRecords = readOnly ? [] : (local.records || []);
  const localRecords = new Map(sourceRecords.map(record => [String(record.id), record]));
  const localDeleted = readOnly ? {} : (local.deletedRecords || {});
  const ids = new Set([...localRecords.keys(), ...Object.keys(localDeleted), ...remoteRecordsMap.keys()]);
  const records = [];
  const deletedRecords = {};
  for (const id of ids) {
    const localRecord = localRecords.get(id);
    const remoteEntry = remoteRecordsMap.get(id);
    const remoteRecord = cloudRecord(id, remoteEntry, remoteManifestsMap, role);
    const localDeleteAt = String(localDeleted[id] || '');
    const remoteDeleteAt = remoteEntry?.deleted ? String(remoteEntry.updatedAt || '') : '';
    const deletedAt = stamp(localDeleteAt) >= stamp(remoteDeleteAt) ? localDeleteAt : remoteDeleteAt;
    let winner = null;
    if (localRecord && remoteRecord) winner = stamp(localRecord.updatedAt) > stamp(remoteRecord.updatedAt) ? localRecord : remoteRecord;
    else winner = localRecord || remoteRecord || null;
    if (winner && remoteRecord && rolesWithManifestRead.includes(role)) {
      if (role === 'field-operator') {
        winner = { ...winner, ...Object.fromEntries(privateRecordFields.map(key => [key, remoteRecord[key] ?? ''])) };
      } else {
        winner = { ...winner };
        for (const key of privateRecordFields) {
          if (!String(winner[key] ?? '').trim() && String(remoteRecord[key] ?? '').trim()) winner[key] = remoteRecord[key];
        }
      }
    }
    if (winner && (!deletedAt || stamp(winner.updatedAt) > stamp(deletedAt))) records.push(winner);
    else if (deletedAt) deletedRecords[id] = deletedAt;
  }
  const history = new Map();
  if (!readOnly) for (const event of local.history || []) if (event?.id) history.set(String(event.id), role === 'field-operator' ? withoutPrivateHistory(event) : event);
  for (const [id, event] of remoteHistoryMap) if (!history.has(id)) history.set(id, role === 'field-operator' ? withoutPrivateHistory(event) : event);
  return {
    records,
    deletedRecords,
    history: Array.from(history.values()).sort((a, b) => stamp(b.at) - stamp(a.at))
  };
}

async function commitEntries(entries, collectionName) {
  for (let start = 0; start < entries.length; start += 400) {
    const batch = writeBatch(db);
    for (const entry of entries.slice(start, start + 400)) {
      if (entry.delete) batch.delete(entry.ref);
      else batch.set(entry.ref, entry.value);
    }
    try {
      await batch.commit();
    } catch (error) {
      error.collectionName = collectionName;
      throw error;
    }
  }
}

async function pushChanges(data) {
  if (currentRole === 'management') return;
  const mayWriteManifests = rolesWithManifestWrite.includes(currentRole);
  const recordEntries = [];
  const manifestEntries = [];
  const wantedRecords = new Map();
  const wantedManifests = new Map();
  for (const record of data.records || []) {
    const id = String(record.id);
    const base = withoutManifest(record);
    const value = { id, record: base, deleted: false, updatedAt: String(record.updatedAt || new Date().toISOString()) };
    wantedRecords.set(id, value);
    if (mayWriteManifests) {
      const manifest = { id, manifest: manifestFrom(record), updatedAt: String(record.importedAt || record.updatedAt || new Date().toISOString()) };
      wantedManifests.set(id, manifest);
    }
  }
  if (mayWriteManifests) {
    for (const [id, deletedAt] of Object.entries(data.deletedRecords || {})) {
      const active = wantedRecords.get(id);
      if (active && stamp(active.updatedAt) > stamp(deletedAt)) continue;
      const value = { id, record: null, deleted: true, updatedAt: String(deletedAt || new Date().toISOString()) };
      wantedRecords.delete(id);
      wantedRecords.set(id, value);
      wantedManifests.delete(id);
      if (remoteManifests.has(id)) manifestEntries.push({ ref: doc(manifestsRef, await recordKey(id)), delete: true });
    }
  }

  for (const [id, value] of wantedRecords) {
    const signature = stable(value);
    if (recordCache.get(id) === signature) continue;
    recordEntries.push({ ref: doc(recordsRef, await recordKey(id)), value });
  }

  for (const [id, value] of wantedManifests) {
    const signature = stable(value);
    if (manifestCache.get(id) === signature) continue;
    manifestEntries.push({ ref: doc(manifestsRef, await recordKey(id)), value });
  }

  const historyEntries = [];
  for (const event of data.history || []) {
    if (!event?.id) continue;
    const id = String(event.id), safeEvent = withoutPrivateHistory(event), signature = stable(safeEvent);
    if (historyCache.get(id) === signature) continue;
    historyEntries.push({ ref: doc(historyRef, id), value: { id, event: safeEvent } });
  }
  await commitEntries(recordEntries, 'sharedYardRecords');
  for (const [id, value] of wantedRecords) recordCache.set(id, stable(value));
  await commitEntries(manifestEntries, 'sharedYardManifests');
  if (mayWriteManifests) for (const [id, value] of wantedManifests) manifestCache.set(id, stable(value));
  await commitEntries(historyEntries, 'sharedYardHistory');
  for (const event of data.history || []) {
    if (!event?.id) continue;
    const id = String(event.id), safeEvent = withoutPrivateHistory(event);
    historyCache.set(id, stable(safeEvent));
    remoteHistory.set(id, safeEvent);
  }
  remoteRecords = new Map(wantedRecords);
  if (mayWriteManifests) remoteManifests = new Map(wantedManifests);
}

async function reconcile() {
  if (!currentUser || !collectionReady || !bridge()) return;
  const merged = mergeWorkspace(bridge().getSnapshot(), remoteRecords, remoteManifests, remoteHistory, currentRole);
  const signature = stable(merged);
  if (signature !== lastApplied) {
    lastApplied = signature;
    bridge().applyCloudSnapshot(merged);
  }
  status(navigator.onLine ? 'syncing' : 'offline');
  await pushChanges(merged);
  status(navigator.onLine ? 'synced' : 'offline');
}

function scheduleReconcile() {
  const task = reconcileQueue.then(reconcile);
  reconcileQueue = task.catch(error => {
    console.error('Shared yard sync failed', error);
    const denied = error?.code === 'permission-denied' || error?.code === 'firestore/permission-denied';
    status('error', { message: denied
      ? `Firebase rejected a write to ${error.collectionName || 'shared yard data'}. Your device copy is safe; sync is incomplete.`
      : `Could not sync${error.collectionName ? ` ${error.collectionName}` : ''} right now. Your changes remain saved on this device; try Sync now when the connection is back.` });
  });
  return task;
}

async function readCloudCollections() {
  const read = (ref, collectionName) => getDocs(ref).catch(error => {
    error.collectionName = collectionName;
    throw error;
  });
  const reads = [read(recordsRef, 'sharedYardRecords'), read(historyRef, 'sharedYardHistory')];
  if (rolesWithManifestRead.includes(currentRole)) reads.push(read(manifestsRef, 'sharedYardManifests'));
  const snapshots = await Promise.all(reads);
  return {
    records: readRecords(snapshots[0]),
    history: readHistory(snapshots[1]),
    manifests: rolesWithManifestRead.includes(currentRole) ? readManifests(snapshots[2]) : new Map()
  };
}

async function ensureTeamMemberProfile(user) {
  const ref = doc(teamMembersRef, user.uid);
  const snapshot = await getDoc(ref);
  const now = new Date().toISOString();
  const email = String(user.email || '');
  if (!snapshot.exists()) await setDoc(ref, { email, createdAt: now, updatedAt: now });
  else if (snapshot.data()?.email !== email) await setDoc(ref, { email, updatedAt: now }, { merge: true });
}

async function listTeamUsers() {
  if (!currentUser || currentRole !== 'administrator') throw new Error('Only an Administrator can manage team accounts.');
  const [members, roles] = await Promise.all([getDocs(teamMembersRef), getDocs(userRolesRef)]);
  const users = new Map();
  members.forEach(item => users.set(item.id, { uid: item.id, email: String(item.data()?.email || ''), createdAt: String(item.data()?.createdAt || ''), role: 'disabled' }));
  roles.forEach(item => {
    const existing = users.get(item.id) || { uid: item.id, email: '', createdAt: '', role: 'disabled' };
    existing.role = String(item.data()?.role || 'disabled');
    users.set(item.id, existing);
  });
  return Array.from(users.values()).sort((a, b) => a.email.localeCompare(b.email) || a.uid.localeCompare(b.uid));
}

async function assignTeamRole(uid, role) {
  if (!currentUser || currentRole !== 'administrator') throw new Error('Only an Administrator can manage team accounts.');
  if (!uid || !allowedRoleAssignments.includes(role)) throw new Error('Choose a valid team member and role.');
  if (uid === currentUser.uid && role !== 'administrator') throw new Error('Assign another Administrator before changing your own role.');
  await setDoc(doc(userRolesRef, uid), { role });
}

async function refreshFromServer() {
  if (!currentUser || !currentRole) return;
  const cloud = await readCloudCollections();
  remoteRecords = cloud.records;
  remoteHistory = cloud.history;
  remoteManifests = cloud.manifests;
  recordCache = new Map(Array.from(remoteRecords, ([id, value]) => [id, stable(value)]));
  manifestCache = new Map(Array.from(remoteManifests, ([id, value]) => [id, stable(value)]));
  historyCache = new Map(Array.from(remoteHistory, ([id, event]) => [id, stable(event)]));
  collectionReady = true;
  await scheduleReconcile();
}

function stopListeners() {
  stopRecords?.(); stopManifests?.(); stopHistory?.();
  stopRecords = null; stopManifests = null; stopHistory = null;
  collectionReady = false;
  remoteRecords = new Map(); remoteManifests = new Map(); remoteHistory = new Map();
  recordCache = new Map(); manifestCache = new Map(); historyCache = new Map();
  lastApplied = ''; currentRole = '';
}

async function startSession(user) {
  stopListeners();
  status('syncing');
  try {
    await ensureTeamMemberProfile(user);
    const roleSnapshot = await getDoc(doc(db, 'userRoles', user.uid));
    const role = roleSnapshot.exists() ? String(roleSnapshot.data()?.role || '').toLowerCase() : '';
    if (!['operations-clerk', 'field-operator', 'management', 'administrator'].includes(role)) {
      status('role-required', { role: '', message: 'This account does not have shared access yet. Ask your team Administrator to assign a role in User management.' });
      return;
    }
    currentRole = role;
    status('syncing');
    await refreshFromServer();
    stopRecords = onSnapshot(recordsRef, snapshot => {
      remoteRecords = readRecords(snapshot);
      recordCache = new Map(Array.from(remoteRecords, ([id, value]) => [id, stable(value)]));
      scheduleReconcile().catch(() => {});
    }, error => scheduleReconcileError(error));
    if (rolesWithManifestRead.includes(currentRole)) {
      stopManifests = onSnapshot(manifestsRef, snapshot => {
        remoteManifests = readManifests(snapshot);
        manifestCache = new Map(Array.from(remoteManifests, ([id, value]) => [id, stable(value)]));
        scheduleReconcile().catch(() => {});
      }, error => scheduleReconcileError(error));
    }
    stopHistory = onSnapshot(historyRef, snapshot => {
      remoteHistory = readHistory(snapshot);
      historyCache = new Map(Array.from(remoteHistory, ([id, event]) => [id, stable(event)]));
      scheduleReconcile().catch(() => {});
    }, error => scheduleReconcileError(error));
  } catch (error) {
    const denied = error?.code === 'permission-denied' || error?.code === 'firestore/permission-denied';
    const message = denied
      ? `Firebase denied access to ${error.collectionName || 'shared yard data'}. The data saved on this device is safe. Update that collection’s Firestore rule, then tap Sync now again.`
      : 'Could not connect to the shared yard. Your device copy is safe; check the connection and try again.';
    error.userMessage = message;
    status('error', { message });
    throw error;
  }
}

function scheduleReconcileError(error) {
  console.error('Shared yard listener failed', error);
  const denied = error?.code === 'permission-denied' || error?.code === 'firestore/permission-denied';
  status('error', { message: denied ? 'Firebase denied access under this account’s assigned role.' : 'The shared connection stopped. Your device copy is still saved.' });
}

window.yardFirebase = {
  currentUser: () => currentUser,
  currentRole: () => currentRole,
  signIn: (email, password) => signInWithEmailAndPassword(auth, email, password),
  createAccount: (email, password) => createUserWithEmailAndPassword(auth, email, password),
  resetPassword: email => sendPasswordResetEmail(auth, email),
  signOut: () => signOut(auth),
  listTeamUsers,
  assignTeamRole,
  saveData: () => { if (!currentUser || !currentRole || !collectionReady) return Promise.resolve(); status('syncing'); return scheduleReconcile().catch(() => {}); },
  syncNow: async () => {
    if (!currentUser) throw new Error('Sign in first');
    try { await startSession(currentUser); }
    catch (error) { error.statusAlreadyShown = true; throw error; }
    if (!currentRole) throw new Error('This account has no shared role. Ask your team Administrator to assign one in User management.');
  }
};

window.addEventListener('online', () => { if (currentUser && currentRole) refreshFromServer().catch(scheduleReconcileError); });
window.addEventListener('offline', () => { if (currentUser) status('offline'); });
status('loading');
onAuthStateChanged(auth, user => {
  currentUser = user || null;
  if (!currentUser) { stopListeners(); status('local'); return; }
  startSession(currentUser).catch(() => {});
});
