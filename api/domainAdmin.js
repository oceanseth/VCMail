'use strict';

/**
 * Roles and the approval gate for a mail domain.
 *
 * Everything here lives under `domainAdmin/` in the domain's Realtime
 * Database and is read and written only by this server (the database rules
 * give clients no access to it):
 *
 *     domainAdmin/superadmin          uid of the one superadmin
 *     domainAdmin/approvalRequired    false turns the gate off; anything else is on
 *     domainAdmin/admins/<uid>        true
 *     domainAdmin/pending/<uid>       { username, email, loginEmail, name, requestedAt }
 *
 * How a domain gets a superadmin:
 *   - On a domain with no mailboxes at all, the first person to set one up
 *     becomes the superadmin, and from then on new people wait for approval.
 *   - A domain that already has mailboxes and no superadmin keeps working as
 *     it always has: anyone signed in may take a free address. To manage such
 *     a domain, set domainAdmin/superadmin to a member's uid by hand.
 *
 * A "member" is someone with a mailbox, that is, a users/<uid>/profile. The
 * rules must stop a client from creating that profile, or it could make itself
 * a member. A client can still delete its own profile (rules do not validate
 * deletes), so nothing here relies on the profile being present: the list and
 * removal work from the usernames/ index.
 *
 * On a domain with the gate on, an ordinary member changing address waits
 * for approval like anyone else.
 *
 * Who may do what:
 *   superadmin  everything below, plus: take admin away, remove an admin,
 *               turn the approval gate on or off
 *   admin       see the lists, approve or reject requests, make a member an
 *               admin, remove a member who is not an admin
 *   nobody      may remove, demote or replace the superadmin, or act on themselves
 */

const ROOT = 'domainAdmin';

// Anyone who can sign in can ask for an address, so the queue has a ceiling.
const MAX_PENDING = 200;

function usernameIndexKey(username) {
    return String(username == null ? '' : username).replace(/\./g, ',');
}

function usernameFromIndexKey(key) {
    return String(key == null ? '' : key).replace(/,/g, '.');
}

function encodeEmailForFirebase(email) {
    if (!email) return email;
    return email
        .replace(/\./g, '_dot_')
        .replace(/#/g, '_hash_')
        .replace(/\$/g, '_dollar_')
        .replace(/\[/g, '_lbracket_')
        .replace(/\]/g, '_rbracket_')
        .replace(/@/g, '_at_');
}

/** A uid as Firebase Auth issues them: safe to use as a database key. */
function isValidUid(uid) {
    return typeof uid === 'string' && /^[A-Za-z0-9:_|@-]{1,128}$/.test(uid);
}

async function readAdmin(db) {
    const snap = await db.ref(ROOT).once('value');
    const v = (snap.exists() && snap.val()) || {};
    return {
        superadmin: typeof v.superadmin === 'string' && v.superadmin ? v.superadmin : null,
        approvalRequired: v.approvalRequired !== false,
        admins: v.admins && typeof v.admins === 'object' ? v.admins : {},
        pending: v.pending && typeof v.pending === 'object' ? v.pending : {}
    };
}

function roleOf(admin, uid) {
    if (!admin.superadmin) return null;
    if (admin.superadmin === uid) return 'superadmin';
    if (admin.admins[uid] === true) return 'admin';
    return 'user';
}

function isManager(role) {
    return role === 'superadmin' || role === 'admin';
}

/**
 * Called by setupEmail for someone about to take an address they do not hold.
 * Resolves one of:
 *   { decision: 'proceed' }                 create the mailbox as usual
 *   { decision: 'proceed', first: true }    same, and they are now the superadmin
 *   { decision: 'pending' }                 a request was recorded instead
 */
async function gateNewAddress(db, ctx) {
    const { uid, username, email, isMember } = ctx;
    let admin = await readAdmin(db);

    if (!admin.superadmin) {
        const anyMailbox = isMember || (await db.ref('usernames').limitToFirst(1).once('value')).exists();
        if (anyMailbox) {
            // An open domain. Look again before letting them through: the
            // first person may have claimed the role while we were reading.
            admin = await readAdmin(db);
            if (!admin.superadmin) return { decision: 'proceed' };
        } else {
            // No mailbox and no superadmin: the first person in gets the role.
            // The transaction keeps whoever is already there, so two people
            // arriving together cannot both win.
            await db.ref(`${ROOT}/superadmin`).transaction((current) => current || uid);
            admin = await readAdmin(db);
            if (admin.superadmin === uid) {
                return { decision: 'proceed', first: true };
            }
            if (!admin.superadmin) {
                throw new Error('Could not record the first administrator');
            }
        }
    }

    const role = roleOf(admin, uid);
    if (isManager(role) || !admin.approvalRequired) {
        return { decision: 'proceed' };
    }

    if (!admin.pending[uid] && Object.keys(admin.pending).length >= MAX_PENDING) {
        throw new AdminError(429, 'Too many requests are waiting for approval on this domain. Ask an administrator, then try again.');
    }
    await db.ref(`${ROOT}/pending/${uid}`).set({
        username,
        email,
        loginEmail: String(ctx.loginEmail || '').slice(0, 320),
        // A password account's sign-in email is whatever was typed; say so.
        loginEmailVerified: ctx.loginEmailVerified === true,
        name: String(ctx.name || '').slice(0, 200),
        requestedAt: Date.now()
    });
    return { decision: 'pending' };
}

/** What the signed-in person needs to know about themselves. */
async function getState(db, uid) {
    const admin = await readAdmin(db);
    const role = roleOf(admin, uid);
    const mine = admin.pending[uid];
    return {
        enabled: !!admin.superadmin,
        role,
        approvalRequired: admin.superadmin ? admin.approvalRequired : false,
        pending: mine ? { username: mine.username || '', email: mine.email || '' } : null
    };
}

class AdminError extends Error {
    constructor(statusCode, message) {
        super(message);
        this.statusCode = statusCode;
    }
}

async function requireManager(db, uid) {
    const admin = await readAdmin(db);
    const role = roleOf(admin, uid);
    if (!isManager(role)) throw new AdminError(403, 'Only an administrator of this domain can do that.');
    return { admin, role };
}

async function listUsers(db, uid, domain) {
    const { admin, role } = await requireManager(db, uid);
    const snap = await db.ref('usernames').once('value');
    const index = (snap.exists() && snap.val()) || {};
    const users = Object.entries(index)
        .filter(([, holder]) => typeof holder === 'string')
        .map(([key, holder]) => {
            const username = usernameFromIndexKey(key);
            return { uid: holder, username, email: `${username}@${domain}`, role: roleOf(admin, holder) };
        })
        .sort((a, b) => a.username.localeCompare(b.username));
    const pending = Object.entries(admin.pending)
        .map(([pendingUid, p]) => ({
            uid: pendingUid,
            username: (p && p.username) || '',
            email: (p && p.email) || '',
            loginEmail: (p && p.loginEmail) || '',
            loginEmailVerified: !!(p && p.loginEmailVerified === true),
            name: (p && p.name) || '',
            requestedAt: (p && p.requestedAt) || 0
        }))
        .sort((a, b) => a.requestedAt - b.requestedAt);
    return { you: { uid, role }, approvalRequired: admin.approvalRequired, users, pending };
}

async function profileOf(db, uid) {
    const snap = await db.ref(`users/${uid}/profile`).once('value');
    const p = snap.exists() ? snap.val() : null;
    return p && typeof p.username === 'string' && p.username ? p : null;
}

/**
 * Carry out one administrative action. `isValidUsername` comes from the
 * caller so an approval obeys the same name rules as setupEmail. (The
 * per-domain hook ran when the request was made; it is not asked again.)
 * Throws AdminError for anything refused.
 */
async function performAction(db, actorUid, body, deps) {
    const { admin, role } = await requireManager(db, actorUid);
    const action = body && body.action;
    const domain = deps.domain;

    if (action === 'setApprovalRequired') {
        if (role !== 'superadmin') throw new AdminError(403, 'Only the superadmin can change this setting.');
        if (typeof body.value !== 'boolean') throw new AdminError(400, 'value must be true or false');
        await db.ref(`${ROOT}/approvalRequired`).set(body.value);
        return { approvalRequired: body.value };
    }

    if (action === 'rejectAll') {
        const count = Object.keys(admin.pending).length;
        await db.ref(`${ROOT}/pending`).set(null);
        return { rejected: count };
    }

    const target = body && body.uid;
    if (!isValidUid(target)) throw new AdminError(400, 'A user is required');

    if (action === 'reject') {
        if (!admin.pending[target]) throw new AdminError(404, 'That request no longer exists.');
        await db.ref(`${ROOT}/pending/${target}`).set(null);
        return { rejected: target };
    }

    if (action === 'approve') {
        const request = admin.pending[target];
        if (!request) throw new AdminError(404, 'That request no longer exists.');
        const username = String(request.username || '').toLowerCase();
        // The approval names the address the administrator was looking at. If
        // the person has since asked for a different one, nothing is granted.
        if (typeof body.username !== 'string' || body.username.toLowerCase() !== username) {
            throw new AdminError(409, 'That request has changed. Check the list and try again.');
        }
        if (!deps.isValidUsername(username)) throw new AdminError(400, 'The requested address is not valid. Reject it and ask them to choose another.');
        const email = `${username}@${domain}`;
        const encodedEmail = encodeEmailForFirebase(email);
        const [holderSnap, emailSnap, existing] = await Promise.all([
            db.ref(`usernames/${usernameIndexKey(username)}`).once('value'),
            db.ref(`userEmails/${encodedEmail}`).once('value'),
            profileOf(db, target)
        ]);
        const taken = 'Someone else took that address in the meantime. Reject the request and ask them to choose another.';
        if (holderSnap.exists() && holderSnap.val() !== target) throw new AdminError(409, taken);
        if (emailSnap.exists() && emailSnap.val() && emailSnap.val().uid !== target) throw new AdminError(409, 'That address is already mapped to another user.');
        // Take the address in one step, so two approvals for the same address
        // cannot both win.
        const indexRef = db.ref(`usernames/${usernameIndexKey(username)}`);
        await indexRef.transaction((current) => (current === null || current === undefined || current === target ? target : undefined));
        const holderNow = await indexRef.once('value');
        if (!holderNow.exists() || holderNow.val() !== target) throw new AdminError(409, taken);
        const updates = {};
        if (existing && existing.username !== username) {
            updates[`usernames/${usernameIndexKey(existing.username)}`] = null;
            if (existing.email) updates[`userEmails/${encodeEmailForFirebase(existing.email)}`] = null;
        }
        updates[`users/${target}/profile`] = { username, email };
        updates[`userEmails/${encodedEmail}`] = { uid: target };
        updates[`${ROOT}/pending/${target}`] = null;
        await db.ref().update(updates);
        return { approved: target, username, email };
    }

    if (action === 'setRole' || action === 'removeUser') {
        if (target === actorUid) throw new AdminError(400, 'You cannot change your own access.');
        if (target === admin.superadmin) throw new AdminError(403, 'The superadmin cannot be changed.');
        const targetIsAdmin = admin.admins[target] === true;
        const profile = await profileOf(db, target);

        if (action === 'setRole') {
            if (body.role !== 'admin' && body.role !== 'user') throw new AdminError(400, 'role must be admin or user');
            if (body.role === 'admin' && !profile) throw new AdminError(404, 'That person does not have a mailbox on this domain.');
            if (body.role === 'user' && role !== 'superadmin') throw new AdminError(403, 'Only the superadmin can take admin away.');
            await db.ref(`${ROOT}/admins/${target}`).set(body.role === 'admin' ? true : null);
            return { uid: target, role: body.role };
        }

        if (targetIsAdmin && role !== 'superadmin') throw new AdminError(403, 'Only the superadmin can remove an admin.');
        // Work from the index, not the profile: free every address that points
        // at this person, whatever their profile says or whether it exists.
        const indexSnap = await db.ref('usernames').once('value');
        const index = (indexSnap.exists() && indexSnap.val()) || {};
        const held = Object.keys(index).filter((key) => index[key] === target);
        if (!held.length && !profile) throw new AdminError(404, 'That person does not have a mailbox on this domain.');
        // Every address stops and the person stops being a member. Mail
        // already stored for them is left in place.
        const updates = {};
        const addresses = new Set(held.map((key) => `${usernameFromIndexKey(key)}@${domain}`));
        if (profile && profile.email) addresses.add(profile.email);
        for (const key of held) updates[`usernames/${key}`] = null;
        for (const address of addresses) {
            const path = `userEmails/${encodeEmailForFirebase(address)}`;
            const mapped = await db.ref(path).once('value');
            if (mapped.exists() && mapped.val() && mapped.val().uid === target) updates[path] = null;
        }
        updates[`users/${target}/profile`] = null;
        updates[`${ROOT}/admins/${target}`] = null;
        updates[`${ROOT}/pending/${target}`] = null;
        await db.ref().update(updates);
        return { removed: target, usernames: held.map(usernameFromIndexKey) };
    }

    throw new AdminError(400, 'Unknown action');
}

module.exports = {
    ROOT,
    MAX_PENDING,
    AdminError,
    readAdmin,
    roleOf,
    gateNewAddress,
    getState,
    listUsers,
    performAction,
    isValidUid
};
