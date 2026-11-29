import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { initializeTestEnvironment, assertFails, assertSucceeds } from '@firebase/rules-unit-testing';
import { collection, doc, getDoc, getDocs, query, where, setDoc } from 'firebase/firestore';

const projectId = 'demo-cvl-rules';
const rules = await readFile(new URL('./firestore.rules', import.meta.url), 'utf8');
const env = await initializeTestEnvironment({
  projectId,
  firestore: { rules, host: '127.0.0.1', port: 8080 }
});
const timestamp = '2026-11-29T00:00:00.000Z';
const roles = {
  clerk: 'operations-clerk',
  field: 'field-operator',
  management: 'management',
  administrator: 'administrator',
  disabled: 'disabled'
};
const contexts = {};
let passed = 0;
let failed = 0;

const baseRecord = (id, extra = {}) => ({
  id, van: id.toUpperCase(), bay: '', face: '', block: '', stack: 0, level: 0,
  status: 'awaiting-location', cyStrippedAt: '', withdrawnAt: '', bypassedAt: '',
  preAssignedAt: '', yardReceivedAt: '', lastPosition: '', lastLocation: '',
  importedAt: '', importBatchId: '', importFileName: '', createdAt: timestamp,
  updatedAt: timestamp, ...extra
});
const recordWrapper = (id, record, safeRecordVersion = 1) => ({
  id, record, deleted: false, updatedAt: record.updatedAt || timestamp,
  ...(safeRecordVersion ? { safeRecordVersion } : {})
});
const historyEvent = (id, extra = {}) => ({
  id, at: timestamp, type: 'put-away', van: id.toUpperCase(), bay: 'A', face: '',
  block: '01', stack: 1, level: 4, from: '', detail: '', ...extra
});
const historyWrapper = (id, event, safeHistoryVersion = 1) => ({
  id, event, ...(safeHistoryVersion ? { safeHistoryVersion } : {})
});

async function check(name, operation, shouldSucceed) {
  try {
    if (shouldSucceed) await assertSucceeds(operation());
    else await assertFails(operation());
    passed++;
    console.log(`PASS ${name}`);
  } catch (error) {
    failed++;
    console.error(`FAIL ${name}: ${error.message}`);
  }
}

async function seed() {
  await env.withSecurityRulesDisabled(async context => {
    const db = context.firestore();
    for (const [uid, role] of Object.entries(roles)) {
      if (role !== 'disabled') await setDoc(doc(db, 'userRoles', uid), { role });
      else await setDoc(doc(db, 'userRoles', uid), { role: 'disabled' });
      await setDoc(doc(db, 'teamMembers', uid), { email: `${uid}@example.test`, createdAt: timestamp, updatedAt: timestamp });
      await setDoc(doc(db, 'sharedYardRecords', `yard-update-${uid}`), recordWrapper(`yard-update-${uid}`, baseRecord(`yard-update-${uid}`)));
      await setDoc(doc(db, 'sharedYardRecords', `manifest-update-${uid}`), recordWrapper(`manifest-update-${uid}`, baseRecord(`manifest-update-${uid}`)));
      await setDoc(doc(db, 'sharedYardRecords', `delete-update-${uid}`), recordWrapper(`delete-update-${uid}`, baseRecord(`delete-update-${uid}`)));
      await setDoc(doc(db, 'sharedYardRecords', `legacy-tombstone-${uid}`), { id: `legacy-tombstone-${uid}`, record: null, deleted: true, updatedAt: timestamp });
      await setDoc(doc(db, 'sharedYardHistory', `history-update-${uid}`), historyWrapper(`history-update-${uid}`, historyEvent(`history-update-${uid}`)));
    }
    await setDoc(doc(db, 'sharedYardRecords', 'safe-record'), recordWrapper('safe-record', baseRecord('safe-record')));
    const legacyRecord = baseRecord('legacy-record', {
      bay: 'A', face: '', block: '01', stack: 1, level: 4, status: 'in-yard',
      consignee: 'PRIVATE CONSIGNEE', loadType: 'LCL', vessel: 'PRIVATE VESSEL', voyage: '99'
    });
    await setDoc(doc(db, 'sharedYardRecords', 'legacy-record'), recordWrapper('legacy-record', legacyRecord, 0));
    await setDoc(doc(db, 'sharedYardRecords', 'legacy-record-field'), recordWrapper('legacy-record-field', baseRecord('legacy-record-field', { consignee: 'PRIVATE' }), 0));
    await setDoc(doc(db, 'sharedYardHistory', 'safe-history'), historyWrapper('safe-history', historyEvent('safe-history')));
    await setDoc(doc(db, 'sharedYardHistory', 'legacy-history'), historyWrapper('legacy-history', historyEvent('legacy-history', { consignee: 'PRIVATE CONSIGNEE', vessel: 'PRIVATE VESSEL' }), 0));
    await setDoc(doc(db, 'sharedYardManifests', 'private-manifest'), {
      id: 'private-manifest', manifest: { id: 'private-manifest', consignee: 'PRIVATE CONSIGNEE', loadType: 'FCL', vessel: 'VESSEL', voyage: '1' }, updatedAt: timestamp
    });
  });

  contexts.signedOut = env.unauthenticatedContext().firestore();
  contexts.noRole = env.authenticatedContext('no-role', { email: 'no-role@example.test' }).firestore();
  for (const [name, role] of Object.entries(roles)) {
    contexts[name] = env.authenticatedContext(name, { email: `${name}@example.test` }).firestore();
  }
}

function validManifestRecord(id) {
  return recordWrapper(id, baseRecord(id));
}
function validOpeningStock(id) {
  return recordWrapper(id, baseRecord(id, { bay: 'A', block: '01', stack: 1, level: 4, status: 'in-yard' }));
}
function validManifest(id) {
  return { id, manifest: { id, consignee: 'Consignee', loadType: 'FCL', vessel: 'Vessel', voyage: '1' }, updatedAt: timestamp };
}

try {
  await seed();

  // Role-specific list queries: lower roles must filter to validated safe markers.
  for (const name of ['clerk', 'field', 'management', 'administrator']) {
    const db = contexts[name];
    const unrestricted = ['clerk', 'administrator'].includes(name);
    await check(`${name}: records list with role-appropriate query`, () => getDocs(unrestricted ? collection(db, 'sharedYardRecords') : query(collection(db, 'sharedYardRecords'), where('safeRecordVersion', '==', 1))), true);
    await check(`${name}: history list with role-appropriate query`, () => getDocs(unrestricted ? collection(db, 'sharedYardHistory') : query(collection(db, 'sharedYardHistory'), where('safeHistoryVersion', '==', 1))), true);
    if (!unrestricted) {
      await check(`${name}: unfiltered records list rejected`, () => getDocs(collection(db, 'sharedYardRecords')), false);
      await check(`${name}: unfiltered history list rejected`, () => getDocs(collection(db, 'sharedYardHistory')), false);
    }
    await check(`${name}: manifest list readable`, () => getDocs(collection(db, 'sharedYardManifests')), true);
  }
  for (const name of ['field', 'management']) {
    await check(`${name}: cannot directly read an unmarked record containing legacy private fields`, () => getDoc(doc(contexts[name], 'sharedYardRecords', 'legacy-record')), false);
  }
  for (const name of ['signedOut', 'noRole', 'disabled']) {
    const db = contexts[name];
    for (const coll of ['sharedYardRecords', 'sharedYardManifests', 'sharedYardHistory']) {
      await check(`${name}: ${coll} list rejected`, () => getDocs(collection(db, coll)), false);
    }
  }

  // Role and team profile access.
  for (const name of ['clerk', 'field', 'management', 'administrator', 'noRole', 'disabled']) {
    await check(`${name}: can read own role document`, () => getDoc(doc(contexts[name], 'userRoles', name === 'noRole' ? 'no-role' : name)), true);
    await check(`${name}: can read own team profile`, () => getDoc(doc(contexts[name], 'teamMembers', name === 'noRole' ? 'no-role' : name)), true);
    await check(`${name}: cannot list all team profiles`, () => getDocs(collection(contexts[name], 'teamMembers')), name === 'administrator');
    await check(`${name}: cannot list all roles`, () => getDocs(collection(contexts[name], 'userRoles')), name === 'administrator');
  }
  await check('signed out: cannot read team profile', () => getDoc(doc(contexts.signedOut, 'teamMembers', 'clerk')), false);
  await check('signed out: cannot read role document', () => getDoc(doc(contexts.signedOut, 'userRoles', 'clerk')), false);

  // Record creation and update permissions.
  for (const name of ['clerk', 'field', 'management', 'administrator', 'noRole', 'disabled', 'signedOut']) {
    const db = contexts[name];
    const manifestAllowed = ['clerk', 'administrator'].includes(name);
    const openingStockAllowed = ['field', 'administrator'].includes(name);
    const uid = name.replace(/[^a-z0-9]/gi, '-');
    await check(`${name}: loading-guide record create`, () => setDoc(doc(db, 'sharedYardRecords', `manifest-${uid}`), validManifestRecord(`manifest-${uid}`)), manifestAllowed);
    await check(`${name}: opening-stock record create`, () => setDoc(doc(db, 'sharedYardRecords', `opening-${uid}`), validOpeningStock(`opening-${uid}`)), openingStockAllowed);
    await check(`${name}: cannot create tombstone`, () => setDoc(doc(db, 'sharedYardRecords', `tombstone-${uid}`), { id: `tombstone-${uid}`, record: null, deleted: true, updatedAt: timestamp, safeRecordVersion: 1 }), false);
    await check(`${name}: yard status update`, () => setDoc(doc(db, 'sharedYardRecords', `yard-update-${name}`), recordWrapper(`yard-update-${name}`, baseRecord(`yard-update-${name}`, { status: 'in-yard', bay: 'A', block: '01', stack: 1, level: 4 })), { merge: false }), ['field', 'administrator'].includes(name));
    await check(`${name}: manifest metadata refresh`, () => setDoc(doc(db, 'sharedYardRecords', `manifest-update-${name}`), recordWrapper(`manifest-update-${name}`, baseRecord(`manifest-update-${name}`, { importedAt: '2026-11-29T01:00:00.000Z', updatedAt: '2026-11-29T01:00:00.000Z' }))), manifestAllowed);
    await check(`${name}: tombstone update`, () => setDoc(doc(db, 'sharedYardRecords', `delete-update-${name}`), { id: `delete-update-${name}`, record: null, deleted: true, updatedAt: timestamp, safeRecordVersion: 1 }), manifestAllowed);
    await check(`${name}: legacy tombstone marker migration`, () => setDoc(doc(db, 'sharedYardRecords', `legacy-tombstone-${name}`), { id: `legacy-tombstone-${name}`, record: null, deleted: true, updatedAt: timestamp, safeRecordVersion: 1 }), manifestAllowed);
  }
  await check('Operations Clerk: cannot put private fields in base record', () => setDoc(doc(contexts.clerk, 'sharedYardRecords', 'private-base'), recordWrapper('private-base', baseRecord('private-base', { consignee: 'should not be in this collection' }))), false);

  // Private manifest collection permissions.
  for (const name of ['clerk', 'field', 'management', 'administrator', 'noRole', 'disabled', 'signedOut']) {
    await check(`${name}: manifest create`, () => setDoc(doc(contexts[name], 'sharedYardManifests', `manifest-${name}`), validManifest(`manifest-${name}`)), ['clerk', 'administrator'].includes(name));
  }

  // History reads, safe writes, updates, and legacy cleanup.
  for (const name of ['clerk', 'field', 'management', 'administrator', 'noRole', 'disabled', 'signedOut']) {
    const db = contexts[name];
    const allowed = ['clerk', 'field', 'administrator'].includes(name);
    const id = `new-history-${name}`;
    await check(`${name}: safe history create`, () => setDoc(doc(db, 'sharedYardHistory', id), historyWrapper(id, historyEvent(id))), allowed);
    await check(`${name}: private history fields rejected`, () => setDoc(doc(db, 'sharedYardHistory', `private-history-${name}`), historyWrapper(`private-history-${name}`, historyEvent(`private-history-${name}`, { consignee: 'private' }))), false);
    await check(`${name}: history update`, () => setDoc(doc(db, 'sharedYardHistory', `history-update-${name}`), historyWrapper(`history-update-${name}`, historyEvent(`history-update-${name}`, { detail: 'updated' }))), ['clerk', 'administrator'].includes(name));
  }

  const cleanedRecord = withoutPrivateRecord(baseRecord('legacy-record', { bay: 'A', block: '01', stack: 1, level: 4, status: 'in-yard' }));
  await check('Operations Clerk: legacy record cleanup and marker', () => setDoc(doc(contexts.clerk, 'sharedYardRecords', 'legacy-record'), recordWrapper('legacy-record', cleanedRecord)), true);
  const cleanedEvent = historyEvent('legacy-history');
  await check('Administrator: legacy history cleanup and marker', () => setDoc(doc(contexts.administrator, 'sharedYardHistory', 'legacy-history'), historyWrapper('legacy-history', cleanedEvent)), true);
  const cleanedUnmigratedRecord = withoutPrivateRecord(baseRecord('legacy-record-field'));
  await check('Field Operator: cannot migrate legacy private record', () => setDoc(doc(contexts.field, 'sharedYardRecords', 'legacy-record-field'), recordWrapper('legacy-record-field', cleanedUnmigratedRecord)), false);

  // Role assignment and own-profile creation.
  for (const name of ['clerk', 'field', 'management', 'administrator', 'noRole', 'disabled', 'signedOut']) {
    await check(`${name}: role assignment`, () => setDoc(doc(contexts[name], 'userRoles', `assigned-by-${name}`), { role: 'field-operator' }), name === 'administrator');
  }
  for (const name of ['clerk', 'field', 'management', 'administrator', 'noRole', 'disabled']) {
    const uid = `new-profile-${name}`;
    const db = env.authenticatedContext(uid, { email: `${uid}@example.test` }).firestore();
    const profile = { email: `${uid}@example.test`, createdAt: timestamp, updatedAt: timestamp };
    await check(`${name}: create own team profile`, () => setDoc(doc(db, 'teamMembers', uid), profile), true);
    await check(`${name}: cannot create another user's team profile`, () => setDoc(doc(db, 'teamMembers', `other-${uid}`), profile), false);
  }
} finally {
  await env.cleanup();
}

console.log(`\nRules checks completed: ${passed} passed, ${failed} failed.`);
if (failed) process.exitCode = 1;

function withoutPrivateRecord(record) {
  const value = { ...record };
  for (const key of ['consignee', 'loadType', 'vessel', 'voyage']) delete value[key];
  return value;
}
