import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { bad, conflict, unauthorized } from './errors.js';
import { isLanguage } from './i18n.js';
import { normalizePhone } from './nlu.js';

const sha = (s) => createHash('sha256').update(s).digest('hex');

function cleanName(v, label) {
  const s = String(v ?? '').trim();
  if (!s || s.length > 60) throw bad(`${label} is required (1-60 characters)`);
  return s;
}

function cleanContact(c) {
  const phone = normalizePhone(c?.phone);
  if (!phone) throw bad('Contact phone must be a valid Indian mobile number');
  return { id: randomUUID(), name: cleanName(c?.name, 'Contact name'), phone };
}

/** Public shape - never leaks tokenHash. */
export const userView = (u) => ({
  id: u.id,
  name: u.name,
  language: u.language,
  contacts: u.contacts,
  createdAt: u.createdAt,
  updatedAt: u.updatedAt,
});

export class UserService {
  constructor({ store, config }) {
    this.store = store;
    this.max = config.maxContacts;
  }

  /** Setup screen: create profile. Returns the one-time bearer token. */
  create({ name, language = 'en', contacts = [] }) {
    if (!isLanguage(language)) throw bad('language must be one of hi, te, en');
    if (!Array.isArray(contacts) || contacts.length > this.max) throw bad(`At most ${this.max} contacts`);
    const token = randomBytes(24).toString('base64url');
    const now = new Date().toISOString();
    const user = {
      id: randomUUID(),
      tokenHash: sha(token),
      name: cleanName(name, 'Name'),
      language,
      contacts: this.#dedupe(contacts.map(cleanContact)),
      createdAt: now,
      updatedAt: now,
    };
    this.store.put('users', user);
    return { user, token };
  }

  authenticate(token) {
    if (!token) throw unauthorized();
    const h = sha(token);
    const user = this.store.list('users', (u) => u.tokenHash === h)[0];
    if (!user) throw unauthorized();
    return user;
  }

  update(user, { name, language }) {
    if (name !== undefined) user.name = cleanName(name, 'Name');
    if (language !== undefined) {
      if (!isLanguage(language)) throw bad('language must be one of hi, te, en');
      user.language = language;
    }
    return this.#save(user);
  }

  addContact(user, c) {
    if (user.contacts.length >= this.max) throw conflict(`At most ${this.max} contacts`);
    const contact = cleanContact(c);
    if (user.contacts.some((x) => x.phone === contact.phone)) throw conflict('Contact already saved');
    user.contacts.push(contact);
    this.#save(user);
    return contact;
  }

  removeContact(user, id) {
    const before = user.contacts.length;
    user.contacts = user.contacts.filter((c) => c.id !== id);
    if (user.contacts.length === before) throw bad('No such contact');
    return this.#save(user);
  }

  #dedupe(list) {
    const seen = new Set();
    return list.filter((c) => !seen.has(c.phone) && seen.add(c.phone));
  }

  #save(user) {
    user.updatedAt = new Date().toISOString();
    this.store.put('users', user);
    return user;
  }
}
