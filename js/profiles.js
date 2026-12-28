import { DEFAULT_PROFILE_ID, DEFAULT_PROFILE_NAME } from './config.js';
import {
  deleteDatabase,
  ensureDefaultSettings,
  getProfileDbName,
  idbDelete,
  idbGet,
  idbGetAll,
  idbPut,
  openProfileDB,
  openRegistryDB
} from './db.js';
import { generateId } from './utils.js';

function cleanProfileName(raw) {
  return String(raw || '').trim().replace(/\s{2,}/g, ' ');
}

export async function listProfiles() {
  const regDb = await openRegistryDB();
  const list = await idbGetAll(regDb, 'profiles');
  return list.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
}

export async function getActiveProfileId() {
  const regDb = await openRegistryDB();
  const meta = await idbGet(regDb, 'meta', 'activeProfileId');
  return meta?.value || null;
}

export async function setActiveProfileId(profileId) {
  const regDb = await openRegistryDB();
  await idbPut(regDb, 'meta', { key: 'activeProfileId', value: profileId });
}

export async function initProfiles() {
  const regDb = await openRegistryDB();
  let profiles = await listProfiles();

  if (profiles.length === 0) {
    const now = new Date().toISOString();
    const first = {
      id: DEFAULT_PROFILE_ID,
      name: DEFAULT_PROFILE_NAME,
      createdAt: now,
      updatedAt: now
    };
    await idbPut(regDb, 'profiles', first);
    await setActiveProfileId(first.id);
    profiles = [first];
  }

  let activeId = await getActiveProfileId();
  let activeProfile = profiles.find((p) => p.id === activeId);

  if (!activeProfile) {
    activeProfile = profiles[0];
    await setActiveProfileId(activeProfile.id);
  }

  return { profiles, activeProfile };
}

export async function createProfile(rawName) {
  const name = cleanProfileName(rawName);
  if (!name) {
    throw new Error('Enter a profile name.');
  }
  if (name.length > 40) {
    throw new Error('Profile name must be 40 characters or fewer.');
  }

  const existing = await listProfiles();
  if (existing.some((p) => p.name.toLowerCase() === name.toLowerCase())) {
    throw new Error(`A profile named "${name}" already exists.`);
  }

  const now = new Date().toISOString();
  const profile = {
    id: generateId('prof'),
    name,
    createdAt: now,
    updatedAt: now
  };

  const regDb = await openRegistryDB();
  await idbPut(regDb, 'profiles', profile);

  // Immediately create and seed its isolated database.
  const profDb = await openProfileDB(profile.id);
  await ensureDefaultSettings(profDb);

  return profile;
}

export async function renameProfile(profileId, rawName) {
  const name = cleanProfileName(rawName);
  if (!name) {
    throw new Error('Enter a profile name.');
  }
  if (name.length > 40) {
    throw new Error('Profile name must be 40 characters or fewer.');
  }

  const existing = await listProfiles();
  const target = existing.find((p) => p.id === profileId);
  if (!target) {
    throw new Error('Profile not found.');
  }
  if (existing.some((p) => p.id !== profileId && p.name.toLowerCase() === name.toLowerCase())) {
    throw new Error(`A profile named "${name}" already exists.`);
  }

  const updated = {
    ...target,
    name,
    updatedAt: new Date().toISOString()
  };

  const regDb = await openRegistryDB();
  await idbPut(regDb, 'profiles', updated);
  return updated;
}

export async function deleteProfile(profileId) {
  const existing = await listProfiles();
  if (existing.length <= 1) {
    throw new Error('You must keep at least one operator profile.');
  }

  const target = existing.find((p) => p.id === profileId);
  if (!target) {
    throw new Error('Profile not found.');
  }

  await deleteDatabase(getProfileDbName(profileId));

  const regDb = await openRegistryDB();
  await idbDelete(regDb, 'profiles', profileId);

  const remaining = await listProfiles();
  let activeId = await getActiveProfileId();
  if (activeId === profileId) {
    activeId = remaining[0].id;
    await setActiveProfileId(activeId);
  }

  return { remaining, activeProfile: remaining.find((p) => p.id === activeId) || remaining[0] };
}