import { initializeApp } from 'https://www.gstatic.com/firebasejs/13.1.0/firebase-app.js';
import { getAuth, createUserWithEmailAndPassword, signInWithEmailAndPassword, sendPasswordResetEmail, sendEmailVerification, signOut, onAuthStateChanged } from 'https://www.gstatic.com/firebasejs/13.1.0/firebase-auth.js';
import { getFirestore, collection, doc, getDoc, getDocs, onSnapshot, setDoc, deleteDoc, query, where, writeBatch } from 'https://www.gstatic.com/firebasejs/13.1.0/firebase-firestore.js';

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
// The v2 collections start from the verified Iloilo backup. The old collections
// remain untouched during cutover so stale app copies cannot merge into this set.
const recordsRef = collection(db, 'sharedYardRecordsV2');
const manifestsRef = collection(db, 'sharedYardManifestsV2');
const historyRef = collection(db, 'sharedYardHistoryV2');
const teamMembersRef = collection(db, 'teamMembers');
const userRolesRef = collection(db, 'userRoles');
const privateRecordFields = ['consignee', 'loadType', 'vessel', 'voyage'];
const SAFE_RECORD_VERSION = 1;
const SAFE_HISTORY_VERSION = 1;
const rolesWithManifestRead = ['operations-clerk', 'field-operator', 'management', 'administrator'];
const rolesWithManifestWrite = ['operations-clerk', 'administrator'];
const allowedRoleAssignments = ['disabled', 'field-operator', 'operations-clerk', 'management', 'administrator'];
let currentUser = null;
let currentRole = '';
let currentSessionStartedAt = 0;
let stopRecords = null;
let stopManifests = null;
let stopHistory = null;
let remoteRecords = new Map();
let remoteManifests = new Map();
let remoteHistory = new Map();
let recordCache = new Map();
let manifestCache = new Map();
let historyCache = new Map();
let deniedWriteSignatures = new Map();
let collectionReady = false;
let cancelInitialSnapshotLoad = null;
let reconcileQueue = Promise.resolve();
let lastApplied = '';
let sessionGeneration = 0;

const bridge = () => window.yardLocatorBridge;
const sessionIsCurrent = (generation, uid) => generation === sessionGeneration && !!currentUser && currentUser.uid === uid;
const status = (value, extra = {}) => window.dispatchEvent(new CustomEvent('yardfirebase-status', { detail: { status: value, user: currentUser, role: currentRole, ...extra } }));
const stamp = value => { const time = Date.parse(value || ''); return Number.isFinite(time) ? time : 0; };
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  }
  return value;
}
const stable = value => JSON.stringify(canonical(value));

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

function canonicalRecordId(value) {
  return String(value ?? '').trim().toLocaleLowerCase().replace(/[\s_\-./()]+/g, '');
}

function readRecords(snapshot) {
  const result = new Map();
  snapshot.forEach(item => {
    const value = item.data();
    const id = String(value?.id || '');
    if (!id || id !== canonicalRecordId(value.deleted ? id : (value.record?.van || id))) return;
    result.set(id, { id, record: value.deleted ? null : value.record, deleted: !!value.deleted, updatedAt: String(value.updatedAt || ''), safeRecordVersion: Number(value.safeRecordVersion || 0) });
  });
  return result;
}

function readManifests(snapshot) {
  const result = new Map();
  snapshot.forEach(item => {
    const value = item.data();
    const id = String(value?.id || '');
    if (id && value.manifest && id === canonicalRecordId(id)) result.set(id, { id, manifest: value.manifest, updatedAt: String(value.updatedAt || '') });
  });
  return result;
}

function readHistory(snapshot) {
  const result = new Map();
  snapshot.forEach(item => {
    const value = item.data();
    if (value?.id && value.event) result.set(String(value.id), { id: String(value.id), event: value.event, safeHistoryVersion: Number(value.safeHistoryVersion || 0) });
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
    const returningImport = role === 'operations-clerk' && !!localRecord && remoteRecord?.status === 'withdrawn'
      && localRecord.status === 'awaiting-location' && !localRecord.bay && !localRecord.face && !localRecord.block
      && !Number(localRecord.stack) && !Number(localRecord.level);
    let winner = null;
    if (returningImport) winner = { ...localRecord };
    else if (localRecord && remoteRecord) winner = stamp(localRecord.updatedAt) > stamp(remoteRecord.updatedAt) ? localRecord : remoteRecord;
    else winner = localRecord || remoteRecord || null;
    if (winner && remoteRecord && role === 'field-operator') {
      winner = { ...winner };
      for (const key of ['van', 'createdAt', 'importedAt', 'importBatchId', 'importFileName']) winner[key] = remoteRecord[key] ?? '';
    }
    if (winner && remoteRecord && role === 'operations-clerk') {
      winner = { ...winner };
      for (const key of ['van', 'createdAt']) winner[key] = remoteRecord[key] ?? '';
      if (!returningImport) {
        for (const key of ['bay', 'face', 'block', 'stack', 'level', 'lastPosition', 'lastLocation', 'status', 'cyStrippedAt', 'withdrawnAt', 'bypassedAt', 'preAssignedAt', 'yardReceivedAt']) winner[key] = remoteRecord[key] ?? '';
      }
    }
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
  const deletedVanIds = new Set(Object.keys(deletedRecords));
  const isDeletedVanEvent = event => deletedVanIds.has(canonicalRecordId(event?.van));
  if (!readOnly) for (const event of local.history || []) if (event?.id && !isDeletedVanEvent(event)) history.set(String(event.id), role === 'field-operator' ? withoutPrivateHistory(event) : event);
  for (const [id, entry] of remoteHistoryMap) if (!history.has(id)) {
    const event = entry?.event || entry;
    if (isDeletedVanEvent(event)) continue;
    history.set(id, role === 'field-operator' ? withoutPrivateHistory(event) : event);
  }
  return {
    records,
    deletedRecords,
    history: Array.from(history.values()).sort((a, b) => stamp(b.at) - stamp(a.at))
  };
}

async function commitEntries(entries, collectionName, generation = sessionGeneration, uid = currentUser?.uid) {
  const committed = [];
  const rejected = [];
  const writeKey = entry => `${collectionName}:${String(entry.id || entry.value?.id || entry.ref.id)}`;
  const signature = entry => entry.delete ? 'delete' : stable(entry.value);
  const pending = entries.filter(entry => deniedWriteSignatures.get(writeKey(entry)) !== (entry.retrySignature || signature(entry)));
  for (let start = 0; start < pending.length; start += 400) {
    if (!sessionIsCurrent(generation, uid)) return { committed, rejected, aborted: true };
    const group = pending.slice(start, start + 400), batch = writeBatch(db);
    for (const entry of group) { if (entry.delete) batch.delete(entry.ref); else batch.set(entry.ref, entry.value); }
    try {
      await batch.commit();
      if (!sessionIsCurrent(generation, uid)) return { committed, rejected, aborted: true };
      committed.push(...group);
    } catch (error) {
      if (error?.code !== 'permission-denied' && error?.code !== 'firestore/permission-denied') {
        error.collectionName = collectionName;
        throw error;
      }
      for (const entry of group) {
        if (!sessionIsCurrent(generation, uid)) return { committed, rejected, aborted: true };
        try {
          if (entry.delete) await deleteDoc(entry.ref);
          else await setDoc(entry.ref, entry.value);
          committed.push(entry);
        } catch (singleError) {
          if (singleError?.code !== 'permission-denied' && singleError?.code !== 'firestore/permission-denied') {
            singleError.collectionName = collectionName;
            throw singleError;
          }
          rejected.push({ collectionName, id: String(entry.id || entry.value?.id || entry.ref.id), signature: entry.retrySignature || signature(entry), error: singleError });
        }
      }
    }
  }
  return { committed, rejected };
}

async function pushChanges(data, generation = sessionGeneration, uid = currentUser?.uid) {
  if (!sessionIsCurrent(generation, uid)) return;
  if (currentRole === 'management') return;
  const mayWriteManifests = rolesWithManifestWrite.includes(currentRole);
  const recordPhases = [[], [], []];
  const manifestEntries = [];
  const wantedRecords = new Map();
  const wantedManifests = new Map();
  const rejected = [];
  const recordPhasesFailed = new Set();
  const manifestFields = new Set([...privateRecordFields, 'importedAt', 'importBatchId', 'importFileName']);
  const yardFields = new Set(['bay', 'face', 'block', 'stack', 'level', 'lastPosition', 'lastLocation', 'status', 'cyStrippedAt', 'withdrawnAt', 'bypassedAt', 'preAssignedAt', 'yardReceivedAt']);
  const wrapper = (id, record, updatedAt, deleted = false) => ({ id, record: deleted ? null : record, deleted, updatedAt, safeRecordVersion: SAFE_RECORD_VERSION });
  const recordKeyCache = new Map();
  const addRecordPhase = (phase, id, value) => recordPhases[phase].push({ id, ref: doc(recordsRef, recordKeyCache.get(id)), value });

  for (const record of data.records || []) {
    const id = String(record.id);
    recordKeyCache.set(id, await recordKey(id));
    if (!sessionIsCurrent(generation, uid)) return;
    const base = withoutManifest(record);
    const value = wrapper(id, base, String(record.updatedAt || new Date().toISOString()));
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
      const remote = remoteRecords.get(id);
      // A tombstone can only update an existing record under the current rules.
      // Keep local delete intent when the record has never reached Firestore.
      if (!remote) continue;
      if (!recordKeyCache.has(id)) recordKeyCache.set(id, await recordKey(id));
      if (!sessionIsCurrent(generation, uid)) return;
      const tombstoneAt = remote.deleted ? String(remote.updatedAt) : String(deletedAt || new Date().toISOString());
      const value = wrapper(id, null, tombstoneAt, true);
      wantedRecords.delete(id);
      wantedRecords.set(id, value);
      wantedManifests.delete(id);
      if (remoteManifests.has(id)) manifestEntries.push({ id, ref: doc(manifestsRef, recordKeyCache.get(id)), delete: true });
    }
  }

  for (const [id, value] of wantedRecords) {
    const remote = remoteRecords.get(id);
    if (value.deleted) {
      if (!remote) continue;
      if (remote.deleted) {
        if (Number(remote.safeRecordVersion || 0) !== SAFE_RECORD_VERSION) addRecordPhase(0, id, value);
        continue;
      }
      if (recordCache.get(id) === stable(value)) continue;
      addRecordPhase(0, id, value);
      continue;
    }
    if (remote?.deleted) continue;
    const baseline = remote?.record ? { ...remote.record } : null;
    const needsCreate = !remote;
    if (needsCreate) {
      const localCreatedAt = stamp(value.record.createdAt || value.record.updatedAt);
      // A filtered Field Operator query intentionally cannot see legacy, unmarked
      // cloud records. Do not mistake that device's older local copy for new stock.
      if (currentRole === 'field-operator' && (!localCreatedAt || localCreatedAt < currentSessionStartedAt)) continue;
      const isValidOpeningStock = value.record.status === 'in-yard' && !!value.record.bay && !!value.record.block && Number(value.record.stack) > 0 && Number(value.record.level) > 0;
      const isValidManifestCreate = value.record.status === 'awaiting-location'
        && !value.record.bay && !value.record.face && !value.record.block && Number(value.record.stack || 0) === 0 && Number(value.record.level || 0) === 0;
      if (isValidOpeningStock || isValidManifestCreate) addRecordPhase(0, id, value);
      else if (currentRole === 'administrator' && mayWriteManifests) {
        const seedRecord = { ...value.record, bay: '', face: '', block: '', stack: 0, level: 0, status: 'awaiting-location' };
        addRecordPhase(0, id, wrapper(id, seedRecord, value.updatedAt));
        if (stable(seedRecord) !== stable(value.record)) addRecordPhase(1, id, value);
      } else addRecordPhase(0, id, value);
      continue;
    }

    let current = baseline;
    let firstPhase = 0;
    const hasLegacyPrivateFields = privateRecordFields.some(field => Object.prototype.hasOwnProperty.call(current, field));
    if (hasLegacyPrivateFields) {
      const cleaned = withoutManifest(current);
      const cleanValue = wrapper(id, cleaned, String(remote.updatedAt || value.updatedAt));
      addRecordPhase(0, id, cleanValue);
      current = cleaned;
      firstPhase = 1;
    }
    const changed = [...new Set([...Object.keys(current), ...Object.keys(value.record)])].filter(key => stable(current[key]) !== stable(value.record[key]));
    const changedManifest = changed.some(key => manifestFields.has(key));
    const changedYard = changed.some(key => yardFields.has(key));
    const manifestPhase = firstPhase;
    if (mayWriteManifests && changedManifest && changedYard) {
      const manifestStage = { ...current };
      for (const key of changed) if (manifestFields.has(key) || key === 'updatedAt') {
        if (Object.prototype.hasOwnProperty.call(value.record, key)) manifestStage[key] = value.record[key];
        else delete manifestStage[key];
      }
      addRecordPhase(manifestPhase, id, wrapper(id, manifestStage, value.updatedAt));
      if (stable(manifestStage) !== stable(value.record)) addRecordPhase(manifestPhase + 1, id, value);
    } else if (stable(current) !== stable(value.record) || Number(remote.safeRecordVersion || 0) !== SAFE_RECORD_VERSION) {
      addRecordPhase(firstPhase, id, value);
    } else if (!hasLegacyPrivateFields && recordCache.get(id) !== stable(value)) {
      addRecordPhase(0, id, value);
    }
  }

  for (const [id, value] of wantedManifests) {
    const signature = stable(value);
    if (manifestCache.get(id) === signature) continue;
    if (!recordKeyCache.has(id)) recordKeyCache.set(id, await recordKey(id));
    if (!sessionIsCurrent(generation, uid)) return;
    manifestEntries.push({ id, ref: doc(manifestsRef, recordKeyCache.get(id)), value });
  }

  const historyEntries = [];
  for (const event of data.history || []) {
    if (!event?.id) continue;
    const id = String(event.id), safeEvent = withoutPrivateHistory(event), value = { id, event: safeEvent, safeHistoryVersion: SAFE_HISTORY_VERSION }, signature = stable(value);
    if (historyCache.get(id) === signature) continue;
    historyEntries.push({ id, ref: doc(historyRef, id), value });
  }

  // Remember the final desired value for each document, even when one record
  // needs a safe multi-step migration. That prevents repeated permission toasts
  // while the same unchanged document is waiting for a role/rules correction.
  const candidates = new Map();
  for (const entry of recordPhases.flat()) candidates.set(`sharedYardRecords:${entry.id}`, entry.delete ? 'delete' : stable(entry.value));
  for (const entry of manifestEntries) candidates.set(`sharedYardManifests:${entry.id}`, entry.delete ? 'delete' : stable(entry.value));
  for (const entry of historyEntries) candidates.set(`sharedYardHistory:${entry.id}`, stable(entry.value));
  for (const [key, signature] of deniedWriteSignatures) if (candidates.get(key) !== signature) deniedWriteSignatures.delete(key);
  for (const entry of recordPhases.flat()) entry.retrySignature = candidates.get(`sharedYardRecords:${entry.id}`);
  for (const entry of manifestEntries) entry.retrySignature = candidates.get(`sharedYardManifests:${entry.id}`);
  for (const entry of historyEntries) entry.retrySignature = candidates.get(`sharedYardHistory:${entry.id}`);

  const rememberResults = (collectionName, result) => {
    for (const item of result.rejected) deniedWriteSignatures.set(`${collectionName}:${item.id}`, item.signature);
    for (const entry of result.committed) {
      const key = `${collectionName}:${entry.id}`;
      const committedSignature = entry.delete ? 'delete' : stable(entry.value);
      if (entry.retrySignature === committedSignature) deniedWriteSignatures.delete(key);
    }
  };

  for (let phase = 0; phase < recordPhases.length; phase++) {
    if (!sessionIsCurrent(generation, uid)) return;
    const entries = recordPhases[phase].filter(entry => !recordPhasesFailed.has(entry.id));
    if (!entries.length) continue;
    const result = await commitEntries(entries, 'sharedYardRecords', generation, uid);
    if (result.aborted || !sessionIsCurrent(generation, uid)) return;
    rememberResults('sharedYardRecords', result);
    rejected.push(...result.rejected);
    for (const item of result.rejected) recordPhasesFailed.add(item.id);
    for (const entry of result.committed) {
      recordCache.set(entry.id, stable(entry.value));
      remoteRecords.set(entry.id, { id: entry.id, record: entry.value.deleted ? null : entry.value.record, deleted: !!entry.value.deleted, updatedAt: entry.value.updatedAt, safeRecordVersion: Number(entry.value.safeRecordVersion || 0) });
    }
  }
  const safeManifestEntries = manifestEntries.filter(entry => !entry.delete || !recordPhasesFailed.has(entry.id));
  if (safeManifestEntries.length) {
    if (!sessionIsCurrent(generation, uid)) return;
    const result = await commitEntries(safeManifestEntries, 'sharedYardManifests', generation, uid);
    if (result.aborted || !sessionIsCurrent(generation, uid)) return;
    rememberResults('sharedYardManifests', result);
    rejected.push(...result.rejected);
    for (const entry of result.committed) {
      if (entry.delete) { manifestCache.delete(entry.id); remoteManifests.delete(entry.id); }
      else { manifestCache.set(entry.id, stable(entry.value)); remoteManifests.set(entry.id, entry.value); }
    }
  }
  if (historyEntries.length) {
    if (!sessionIsCurrent(generation, uid)) return;
    const result = await commitEntries(historyEntries, 'sharedYardHistory', generation, uid);
    if (result.aborted || !sessionIsCurrent(generation, uid)) return;
    rememberResults('sharedYardHistory', result);
    rejected.push(...result.rejected);
    for (const entry of result.committed) {
      historyCache.set(entry.id, stable(entry.value));
      remoteHistory.set(entry.id, entry.value);
    }
  }
  if (rejected.length) {
    const collections = [...new Set(rejected.map(item => item.collectionName))].join(', ');
    const error = new Error(`${rejected.length} change${rejected.length === 1 ? '' : 's'} could not be shared because Firestore denied permission (${collections}). Other permitted changes were saved; rejected changes remain on this device.`);
    error.code = 'permission-denied';
    error.rejected = rejected;
    error.collectionName = collections;
    throw error;
  }
}

async function reconcile(generation = sessionGeneration, uid = currentUser?.uid) {
  if (!sessionIsCurrent(generation, uid) || !collectionReady || !bridge()) return;
  const merged = mergeWorkspace(bridge().getSnapshot(uid), remoteRecords, remoteManifests, remoteHistory, currentRole);
  if (!sessionIsCurrent(generation, uid)) return;
  const signature = stable(merged);
  if (signature !== lastApplied) {
    lastApplied = signature;
    bridge().applyCloudSnapshot(merged);
  }
  status(navigator.onLine ? 'syncing' : 'offline');
  await pushChanges(bridge().getSnapshot(uid), generation, uid);
  if (!sessionIsCurrent(generation, uid)) return;
  if (navigator.onLine && deniedWriteSignatures.size) {
    status('pending-rejected', { message: `${deniedWriteSignatures.size} change${deniedWriteSignatures.size === 1 ? '' : 's'} still need permission. Other changes are shared; your saved device copy is safe. Tap Sync now after the role or rules are corrected.` });
  } else status(navigator.onLine ? 'synced' : 'offline');
}

function scheduleReconcile(generation = sessionGeneration, uid = currentUser?.uid) {
  const task = reconcileQueue.then(() => reconcile(generation, uid));
  reconcileQueue = task.catch(error => {
    if (!sessionIsCurrent(generation, uid)) return;
    if (Array.isArray(error?.rejected)) console.error('Firestore denied these shared yard changes:', error.rejected.map(item => ({ collection: item.collectionName, id: item.id })));
    else console.error('Shared yard sync failed', error);
    const denied = error?.code === 'permission-denied' || error?.code === 'firestore/permission-denied';
    status('error', { message: denied
      ? (error.message || `Firebase rejected a write to ${error.collectionName || 'shared yard data'}. Your device copy is safe; sync is incomplete.`)
      : `Could not sync${error.collectionName ? ` ${error.collectionName}` : ''} right now. Your changes remain saved on this device; try Sync now when the connection is back.` });
  });
  return task;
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

async function auditLegacyData() {
  if (!currentUser || !rolesWithManifestWrite.includes(currentRole)) {
    throw new Error('Sign in as an Operations Clerk or Administrator to audit legacy cloud data.');
  }
  const [recordsSnapshot, historySnapshot] = await Promise.all([getDocs(recordsRef), getDocs(historyRef)]);
  const recordsNeedingMigration = [];
  recordsSnapshot.forEach(item => {
    const value = item.data(), record = value?.record || {};
    if (Number(value?.safeRecordVersion || 0) !== SAFE_RECORD_VERSION || privateRecordFields.some(key => Object.prototype.hasOwnProperty.call(record, key))) {
      recordsNeedingMigration.push(String(value?.id || item.id));
    }
  });
  const historyNeedingMigration = [];
  historySnapshot.forEach(item => {
    const value = item.data(), event = value?.event || {};
    if (Number(value?.safeHistoryVersion || 0) !== SAFE_HISTORY_VERSION || privateRecordFields.some(key => Object.prototype.hasOwnProperty.call(event, key))) {
      historyNeedingMigration.push(String(value?.id || item.id));
    }
  });
  return {
    recordsChecked: recordsSnapshot.size,
    recordsNeedingMigration,
    historyChecked: historySnapshot.size,
    historyNeedingMigration
  };
}

function listenForSharedCollections(generation, uid) {
  const canReadLegacy = rolesWithManifestWrite.includes(currentRole);
  const recordsQuery = canReadLegacy ? recordsRef : query(recordsRef, where('safeRecordVersion', '==', SAFE_RECORD_VERSION));
  const historyQuery = canReadLegacy ? historyRef : query(historyRef, where('safeHistoryVersion', '==', SAFE_HISTORY_VERSION));
  const needsManifests = rolesWithManifestRead.includes(currentRole);
  return new Promise((resolve, reject) => {
    let firstSnapshotsReady = false;
    let recordsReady = false, manifestsReady = !needsManifests, historyReady = false;
    let loadTimer = 0;
    const finishInitialLoad = async () => {
      if (firstSnapshotsReady || !recordsReady || !manifestsReady || !historyReady) return;
      firstSnapshotsReady = true;
      clearTimeout(loadTimer);
      cancelInitialSnapshotLoad = null;
      collectionReady = true;
      try {
        await scheduleReconcile(generation, uid);
        resolve(sessionIsCurrent(generation, uid));
      } catch (error) { reject(error); }
    };
    cancelInitialSnapshotLoad = () => {
      if (firstSnapshotsReady) return;
      firstSnapshotsReady = true;
      clearTimeout(loadTimer);
      resolve(false);
    };
    const listenerError = (error, collectionName) => {
      error.collectionName = collectionName;
      if (firstSnapshotsReady) {
        scheduleReconcileError(error, generation, uid);
        return;
      }
      firstSnapshotsReady = true;
      clearTimeout(loadTimer);
      cancelInitialSnapshotLoad = null;
      collectionReady = false;
      stopRecords?.(); stopManifests?.(); stopHistory?.();
      stopRecords = null; stopManifests = null; stopHistory = null;
      reject(error);
    };
    loadTimer = setTimeout(() => {
      const error = new Error('The shared yard did not finish loading. Your saved device copy is safe; try syncing again when the connection is available.');
      error.code = 'unavailable';
      listenerError(error, 'shared yard data');
    }, 12000);
    stopRecords = onSnapshot(recordsQuery, { includeMetadataChanges: true }, snapshot => {
      if (!sessionIsCurrent(generation, uid)) return;
      remoteRecords = readRecords(snapshot);
      recordCache = new Map(Array.from(remoteRecords, ([id, value]) => [id, stable(value)]));
      if (!snapshot.metadata?.fromCache) recordsReady = true;
      if (firstSnapshotsReady && !snapshot.metadata?.fromCache) scheduleReconcile(generation, uid).catch(() => {});
      else finishInitialLoad();
    }, error => listenerError(error, 'sharedYardRecords'));
    if (needsManifests) {
      stopManifests = onSnapshot(manifestsRef, { includeMetadataChanges: true }, snapshot => {
        if (!sessionIsCurrent(generation, uid)) return;
        remoteManifests = readManifests(snapshot);
        manifestCache = new Map(Array.from(remoteManifests, ([id, value]) => [id, stable(value)]));
        if (!snapshot.metadata?.fromCache) manifestsReady = true;
        if (firstSnapshotsReady && !snapshot.metadata?.fromCache) scheduleReconcile(generation, uid).catch(() => {});
        else finishInitialLoad();
      }, error => listenerError(error, 'sharedYardManifests'));
    }
    stopHistory = onSnapshot(historyQuery, { includeMetadataChanges: true }, snapshot => {
      if (!sessionIsCurrent(generation, uid)) return;
      remoteHistory = readHistory(snapshot);
      historyCache = new Map(Array.from(remoteHistory, ([id, event]) => [id, stable(event)]));
      if (!snapshot.metadata?.fromCache) historyReady = true;
      if (firstSnapshotsReady && !snapshot.metadata?.fromCache) scheduleReconcile(generation, uid).catch(() => {});
      else finishInitialLoad();
    }, error => listenerError(error, 'sharedYardHistory'));
  });
}

function stopListeners() {
  if (cancelInitialSnapshotLoad) {
    const cancel = cancelInitialSnapshotLoad;
    cancelInitialSnapshotLoad = null;
    cancel();
  }
  stopRecords?.(); stopManifests?.(); stopHistory?.();
  stopRecords = null; stopManifests = null; stopHistory = null;
  collectionReady = false;
  remoteRecords = new Map(); remoteManifests = new Map(); remoteHistory = new Map();
  recordCache = new Map(); manifestCache = new Map(); historyCache = new Map();
  deniedWriteSignatures = new Map();
  lastApplied = ''; currentRole = '';
}

async function startSession(user) {
  const generation = ++sessionGeneration;
  const uid = user.uid;
  stopListeners();
  currentRole = '';
  collectionReady = false;
  status('checking-access');
  try {
    await ensureTeamMemberProfile(user);
    if (!sessionIsCurrent(generation, uid)) return;
    const roleSnapshot = await getDoc(doc(db, 'userRoles', user.uid));
    if (!sessionIsCurrent(generation, uid)) return;
    const role = roleSnapshot.exists() ? String(roleSnapshot.data()?.role || '').toLowerCase() : '';
    if (!['operations-clerk', 'field-operator', 'management', 'administrator'].includes(role)) {
      status('role-required', { role: '', message: 'This account does not have shared access yet. Ask your team Administrator to assign a role in User management.' });
      return;
    }
    currentRole = role;
    bridge()?.loadUserCache?.(user.uid);
    bridge()?.rememberRole?.(user.uid, role);
    currentSessionStartedAt = Date.now();
    status('syncing');
    await listenForSharedCollections(generation, uid);
    if (!sessionIsCurrent(generation, uid)) return;
  } catch (error) {
    if (!sessionIsCurrent(generation, uid)) return;
    const denied = error?.code === 'permission-denied' || error?.code === 'firestore/permission-denied';
    const message = Array.isArray(error?.rejected) ? error.message : denied
      ? `Firebase denied ${error.collectionName || 'shared yard data'} for this account’s role. The data saved on this device is safe; check the published role rules and marker-filtered reads.`
      : 'Could not connect to the shared yard. Your device copy is safe; check the connection and try again.';
    error.userMessage = message;
    status('error', { code: error?.code || '', message });
    throw error;
  }
}

function scheduleReconcileError(error, generation = sessionGeneration, uid = currentUser?.uid) {
  if (!sessionIsCurrent(generation, uid)) return;
  console.error('Shared yard listener failed', error);
  const denied = error?.code === 'permission-denied' || error?.code === 'firestore/permission-denied';
  status('error', { code: error?.code || '', message: denied ? 'Firebase denied access under this account’s assigned role.' : 'The shared connection stopped. Your device copy is still saved.' });
}

async function refreshAccountAndSync() {
  if (!auth.currentUser) throw new Error('Sign in first');
  await auth.currentUser.reload();
  await auth.currentUser.getIdToken(true);
  currentUser = auth.currentUser;
  await startSession(currentUser);
  if (!currentRole) { const error = new Error('This account has no shared role yet. Ask an Administrator to assign one.'); error.code = 'role-required'; throw error; }
}

window.yardFirebase = {
  currentUser: () => currentUser,
  currentRole: () => currentRole,
  signIn: (email, password) => signInWithEmailAndPassword(auth, email, password),
  createAccount: (email, password) => createUserWithEmailAndPassword(auth, email, password),
  sendVerificationEmail: () => auth.currentUser ? sendEmailVerification(auth.currentUser) : Promise.reject(new Error('Sign in before requesting a verification email.')),
  resetPassword: email => sendPasswordResetEmail(auth, email),
  signOut: () => signOut(auth),
  listTeamUsers,
  assignTeamRole,
  auditLegacyData,
  saveData: async () => {
    if (!currentUser || !currentRole || !collectionReady) return { rejected: 0, skipped: true };
    status('syncing'); await scheduleReconcile();
    return { rejected: deniedWriteSignatures.size };
  },
  syncNow: async () => {
    const user = auth.currentUser;
    if (!user) throw new Error('Sign in first');
    try {
      if (currentRole && collectionReady && currentUser?.uid === user.uid) {
        const generation = sessionGeneration, uid = user.uid;
        status('syncing');
        let roleSnapshot;
        try { roleSnapshot = await getDoc(doc(db, 'userRoles', uid)); }
        catch (error) {
          if (sessionIsCurrent(generation, uid)) status('error', { message: 'Could not refresh this account’s access. Your device copy is safe; try again when the connection is available.' });
          throw error;
        }
        if (!sessionIsCurrent(generation, uid)) return;
        const role = roleSnapshot.exists() ? String(roleSnapshot.data()?.role || '').toLowerCase() : '';
        if (role === currentRole) await scheduleReconcile(generation, uid);
        else await startSession(user);
      } else await startSession(user);
    }
    catch (error) { error.statusAlreadyShown = true; throw error; }
    if (!currentRole) throw new Error('This account has no shared role. Ask your team Administrator to assign one in User management.');
    if (deniedWriteSignatures.size) { const error = new Error(`${deniedWriteSignatures.size} changes were denied. Your device copy is safe; shared sync is incomplete.`); error.code = 'permission-denied'; throw error; }
  },
  refreshAccountAndSync
};

window.addEventListener('online', () => {
  if (!currentUser) return;
  if (currentRole && collectionReady) { status('syncing'); return; }
  startSession(currentUser).catch(() => {});
});
window.addEventListener('offline', () => { if (currentUser) status('offline'); });
status('loading');
onAuthStateChanged(auth, user => {
  currentUser = user || null;
  if (!currentUser) { sessionGeneration++; stopListeners(); status('local'); return; }
  startSession(currentUser).catch(() => {});
});
