'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { handleSetupEmail, handleDomainAdmin } = require('./api.js');

// ── Fakes ────────────────────────────────────────────────────────────────────

function fakeDatabase(initial = {}) {
    const data = { ...initial }; // flat: path -> value
    const read = (p) => {
        if (p in data) return data[p];
        const prefix = `${p}/`;
        const out = {};
        let any = false;
        for (const [k, v] of Object.entries(data)) {
            if (!k.startsWith(prefix)) continue;
            any = true;
            const rest = k.slice(prefix.length).split('/');
            let node = out;
            rest.forEach((seg, i) => {
                if (i === rest.length - 1) node[seg] = v;
                else node = node[seg] = node[seg] || {};
            });
        }
        return any ? out : null;
    };
    const flatten = (p, v) => {
        if (v !== null && typeof v === 'object') {
            for (const [k, child] of Object.entries(v)) flatten(`${p}/${k}`, child);
        } else if (v !== null && v !== undefined) {
            data[p] = v;
        }
    };
    const write = (p, v) => {
        for (const k of Object.keys(data)) if (k === p || k.startsWith(`${p}/`)) delete data[k];
        flatten(p, v);
    };
    // Like the real database: a key may not contain . $ # [ ] (or be empty).
    const checkPath = (p) => {
        for (const seg of String(p).split('/')) {
            if (seg === '' || /[.$#\[\]]/.test(seg)) throw new Error(`Invalid database path: ${p}`);
        }
    };
    const ref = (p = '') => { if (p) checkPath(p); return refFor(p); };
    const refFor = (p) => ({
        once: async () => {
            const v = read(p);
            return { exists: () => v !== null && v !== undefined, val: () => v };
        },
        limitToFirst: () => refFor(p),
        set: async (v) => write(p, v),
        update: async (updates) => {
            for (const k of Object.keys(updates)) checkPath(p ? `${p}/${k}` : k);
            for (const [k, v] of Object.entries(updates)) write(p ? `${p}/${k}` : k, v);
        },
        // Read and write in one step with no await in between, as a real
        // transaction is atomic; returning undefined leaves the value alone.
        transaction: async (fn) => {
            const next = fn(read(p));
            if (next !== undefined) write(p, next);
            return { committed: next !== undefined };
        }
    });
    return { data, ref };
}

function fakeConfig(domain, db) {
    return { domain, firebaseApp: { database: () => db } };
}

const post = (body) => ({ httpMethod: 'POST', body: JSON.stringify(body) });
const get = () => ({ httpMethod: 'GET' });
const parse = (res) => ({ status: res.statusCode, body: JSON.parse(res.body) });
const tok = (uid, extra = {}) => ({ uid, email: `${uid}@login.example`, name: `Person ${uid}`, ...extra });

function domain(initial = {}, name = 'example.org') {
    const db = fakeDatabase(initial);
    const config = fakeConfig(name, db);
    return {
        db,
        setup: async (uid, username) => parse(await handleSetupEmail(post({ username }), tok(uid), {}, config)),
        state: async (uid) => parse(await handleDomainAdmin('adminState', get(), tok(uid), {}, config)),
        users: async (uid) => parse(await handleDomainAdmin('adminUsers', get(), tok(uid), {}, config)),
        // An approval names the address the administrator saw; unless a test
        // says otherwise, that is whatever is in the list right now.
        act: async (uid, body) => {
            const sent = body && body.action === 'approve' && !('username' in body)
                ? { ...body, username: db.data[`domainAdmin/pending/${body.uid}/username`] }
                : body;
            return parse(await handleDomainAdmin('adminAction', post(sent), tok(uid), {}, config));
        },
        raw: async (route, event, uid) => parse(await handleDomainAdmin(route, event, tok(uid), {}, config))
    };
}

/** A domain where `boss` is superadmin, `adm` is an admin and `member` a plain member. */
async function staffed() {
    const d = domain();
    assert.equal((await d.setup('boss', 'boss')).status, 200);
    for (const [uid, name] of [['adm', 'adminperson'], ['member', 'member']]) {
        assert.equal((await d.setup(uid, name)).status, 202);
        assert.equal((await d.act('boss', { action: 'approve', uid })).status, 200);
    }
    assert.equal((await d.act('boss', { action: 'setRole', uid: 'adm', role: 'admin' })).status, 200);
    return d;
}

// ── The first mailbox ────────────────────────────────────────────────────────

describe('a domain with no mailboxes', () => {
    it('makes the first person the superadmin and gives them the address', async () => {
        const d = domain();
        const res = await d.setup('u1', 'seth');
        assert.equal(res.status, 200);
        assert.equal(res.body.role, 'superadmin');
        assert.equal(d.db.data['usernames/seth'], 'u1');
        assert.equal(d.db.data['domainAdmin/superadmin'], 'u1');
        assert.deepEqual((await d.state('u1')).body, { enabled: true, role: 'superadmin', approvalRequired: true, pending: null });
    });

    it('makes the second person wait, and records who asked', async () => {
        const d = domain();
        await d.setup('u1', 'seth');
        const res = await d.setup('u2', 'admin');
        assert.equal(res.status, 202);
        assert.equal(res.body.pending, true);
        assert.equal(d.db.data['usernames/admin'], undefined);
        assert.equal(d.db.data['users/u2/profile'], undefined);
        assert.equal(d.db.data['domainAdmin/pending/u2/username'], 'admin');
        assert.equal(d.db.data['domainAdmin/pending/u2/email'], 'admin@example.org');
        assert.equal(d.db.data['domainAdmin/pending/u2/loginEmail'], 'u2@login.example');
        const state = (await d.state('u2')).body;
        assert.equal(state.role, 'user');
        assert.deepEqual(state.pending, { username: 'admin', email: 'admin@example.org' });
    });

    it('gives the role to exactly one of two people arriving together', async () => {
        const d = domain();
        const [a, b] = await Promise.all([d.setup('u1', 'alpha'), d.setup('u2', 'bravo')]);
        assert.deepEqual([a.status, b.status].sort(), [200, 202]);
        const winner = a.status === 200 ? 'u1' : 'u2';
        assert.equal(d.db.data['domainAdmin/superadmin'], winner);
        assert.equal(Object.keys(d.db.data).filter((k) => k.startsWith('usernames/')).length, 1);
    });

    it('lets the superadmin ask again without losing the role or queueing', async () => {
        const d = domain();
        await d.setup('u1', 'seth');
        assert.equal((await d.setup('u1', 'seth')).status, 200);
        assert.equal((await d.setup('u1', 'founder')).status, 200);
        assert.equal(d.db.data['usernames/founder'], 'u1');
        assert.equal(d.db.data['usernames/seth'], undefined);
        assert.equal(d.db.data['domainAdmin/superadmin'], 'u1');
    });
});

describe('a domain that already has mailboxes and no superadmin', () => {
    it('stays open exactly as before and records nothing', async () => {
        const d = domain({ 'usernames/old': 'u0', 'users/u0/profile': { username: 'old', email: 'old@example.org' } });
        const res = await d.setup('u1', 'newbie');
        assert.equal(res.status, 200);
        assert.equal(res.body.role, undefined);
        assert.equal(d.db.data['usernames/newbie'], 'u1');
        assert.equal(Object.keys(d.db.data).some((k) => k.startsWith('domainAdmin')), false);
        assert.deepEqual((await d.state('u1')).body, { enabled: false, role: null, approvalRequired: false, pending: null });
    });

    it('gives nobody the lists or the actions', async () => {
        const d = domain({ 'usernames/old': 'u0', 'users/u0/profile': { username: 'old', email: 'old@example.org' } });
        assert.equal((await d.users('u0')).status, 403);
        assert.equal((await d.act('u0', { action: 'setApprovalRequired', value: true })).status, 403);
        assert.equal((await d.act('u0', { action: 'removeUser', uid: 'u0' })).status, 403);
    });

    it('lets an existing member change address without becoming superadmin', async () => {
        const d = domain({ 'usernames/old': 'u0', 'users/u0/profile': { username: 'old', email: 'old@example.org' }, 'userEmails/old_at_example_dot_org': { uid: 'u0' } });
        assert.equal((await d.setup('u0', 'fresh')).status, 200);
        assert.equal(d.db.data['domainAdmin/superadmin'], undefined);
    });
});

// ── Requests ─────────────────────────────────────────────────────────────────

describe('approving and rejecting', () => {
    it('approval creates the mailbox and clears the request', async () => {
        const d = domain();
        await d.setup('boss', 'boss');
        await d.setup('u2', 'First.Last');
        const res = await d.act('boss', { action: 'approve', uid: 'u2' });
        assert.equal(res.status, 200);
        assert.equal(d.db.data['usernames/first,last'], 'u2');
        assert.deepEqual(d.db.data['users/u2/profile/username'], 'first.last');
        assert.equal(d.db.data['users/u2/profile/email'], 'first.last@example.org');
        assert.equal(d.db.data['userEmails/first_dot_last_at_example_dot_org/uid'], 'u2');
        assert.equal(Object.keys(d.db.data).some((k) => k.startsWith('domainAdmin/pending')), false);
        assert.equal((await d.state('u2')).body.pending, null);
        // And they can now keep using setupEmail as a member.
        assert.equal((await d.setup('u2', 'first.last')).status, 200);
    });

    it('refuses an approval when someone took the address in the meantime', async () => {
        const d = domain();
        await d.setup('boss', 'boss');
        await d.setup('u2', 'wanted');
        await d.setup('u3', 'wanted');
        assert.equal((await d.act('boss', { action: 'approve', uid: 'u2' })).status, 200);
        const second = await d.act('boss', { action: 'approve', uid: 'u3' });
        assert.equal(second.status, 409);
        assert.equal(d.db.data['usernames/wanted'], 'u2');
        assert.equal(d.db.data['users/u3/profile'], undefined);
    });

    it('rejection removes the request and creates nothing', async () => {
        const d = domain();
        await d.setup('boss', 'boss');
        await d.setup('u2', 'nope');
        assert.equal((await d.act('boss', { action: 'reject', uid: 'u2' })).status, 200);
        assert.equal(d.db.data['usernames/nope'], undefined);
        assert.equal((await d.state('u2')).body.pending, null);
        assert.equal((await d.act('boss', { action: 'reject', uid: 'u2' })).status, 404);
        assert.equal((await d.act('boss', { action: 'approve', uid: 'u2' })).status, 404);
    });

    it('a new request replaces the same person\'s earlier one', async () => {
        const d = domain();
        await d.setup('boss', 'boss');
        await d.setup('u2', 'first');
        await d.setup('u2', 'second');
        const list = (await d.users('boss')).body;
        assert.equal(list.pending.length, 1);
        assert.equal(list.pending[0].username, 'second');
    });

    it('a taken address is refused outright and leaves no request', async () => {
        const d = domain();
        await d.setup('boss', 'boss');
        assert.equal((await d.setup('u2', 'boss')).status, 409);
        assert.equal(Object.keys(d.db.data).some((k) => k.startsWith('domainAdmin/pending')), false);
    });

    it('with the gate switched off, new people get their address straight away', async () => {
        const d = domain();
        await d.setup('boss', 'boss');
        assert.equal((await d.act('boss', { action: 'setApprovalRequired', value: false })).status, 200);
        assert.equal((await d.setup('u2', 'walkin')).status, 200);
        assert.equal(d.db.data['usernames/walkin'], 'u2');
        assert.equal((await d.state('u2')).body.role, 'user');
        assert.equal((await d.act('boss', { action: 'setApprovalRequired', value: true })).status, 200);
        assert.equal((await d.setup('u3', 'later')).status, 202);
    });
});

// ── Who may do what ──────────────────────────────────────────────────────────

describe('the request queue', () => {
    it('stops growing at its ceiling, and someone already in it can still change their request', async () => {
        const { MAX_PENDING } = require('./domainAdmin');
        const d = domain();
        await d.setup('boss', 'boss');
        for (let i = 0; i < MAX_PENDING; i++) {
            d.db.data[`domainAdmin/pending/q${i}/username`] = `queued${i}`;
        }
        const refused = await d.setup('late', 'latecomer');
        assert.equal(refused.status, 429);
        assert.equal(d.db.data['domainAdmin/pending/late/username'], undefined);
        assert.equal(d.db.data['usernames/latecomer'], undefined);
        const again = await d.setup('q0', 'another');
        assert.equal(again.status, 202);
        assert.equal(d.db.data['domainAdmin/pending/q0/username'], 'another');
    });

    it('records whether the sign-in email was verified', async () => {
        const d = domain();
        await d.setup('boss', 'boss');
        await d.setup('typed', 'typedname');
        const list = (await d.users('boss')).body.pending;
        assert.equal(list[0].loginEmailVerified, false);
    });
});

describe('permissions', () => {
    it('a member and an outsider see no lists and can do nothing', async () => {
        const d = await staffed();
        await d.setup('waiting', 'waiting');
        for (const uid of ['member', 'waiting', 'stranger']) {
            assert.equal((await d.users(uid)).status, 403, uid);
            for (const body of [
                { action: 'approve', uid: 'waiting' },
                { action: 'reject', uid: 'waiting' },
                { action: 'setRole', uid, role: 'admin' },
                { action: 'setRole', uid: 'member', role: 'admin' },
                { action: 'removeUser', uid: 'adm' },
                { action: 'setApprovalRequired', value: false }
            ]) {
                assert.equal((await d.act(uid, body)).status, 403, `${uid} ${body.action}`);
            }
        }
        assert.equal(d.db.data['domainAdmin/pending/waiting/username'], 'waiting');
        assert.equal(d.db.data['domainAdmin/admins/member'], undefined);
        assert.equal(d.db.data['domainAdmin/approvalRequired'], undefined);
    });

    it('the lists show everyone with their role, and requests oldest first', async () => {
        const d = await staffed();
        await d.setup('w1', 'dotted.name');
        const list = (await d.users('adm')).body;
        assert.deepEqual(list.you, { uid: 'adm', role: 'admin' });
        assert.deepEqual(list.users.map((u) => [u.username, u.role]), [['adminperson', 'admin'], ['boss', 'superadmin'], ['member', 'user']]);
        assert.equal(list.users[0].email, 'adminperson@example.org');
        assert.deepEqual(list.pending.map((p) => [p.uid, p.email, p.loginEmail]), [['w1', 'dotted.name@example.org', 'w1@login.example']]);
    });

    it('an admin can approve, reject, promote a member and remove a member', async () => {
        const d = await staffed();
        await d.setup('w1', 'one');
        await d.setup('w2', 'two');
        assert.equal((await d.act('adm', { action: 'approve', uid: 'w1' })).status, 200);
        assert.equal((await d.act('adm', { action: 'reject', uid: 'w2' })).status, 200);
        assert.equal((await d.act('adm', { action: 'setRole', uid: 'w1', role: 'admin' })).status, 200);
        assert.equal(d.db.data['domainAdmin/admins/w1'], true);
        assert.equal((await d.act('adm', { action: 'removeUser', uid: 'member' })).status, 200);
        assert.equal(d.db.data['usernames/member'], undefined);
    });

    it('an admin cannot demote or remove another admin, touch the superadmin, or switch the gate', async () => {
        const d = await staffed();
        await d.act('boss', { action: 'setRole', uid: 'member', role: 'admin' });
        assert.equal((await d.act('adm', { action: 'setRole', uid: 'member', role: 'user' })).status, 403);
        assert.equal((await d.act('adm', { action: 'removeUser', uid: 'member' })).status, 403);
        assert.equal((await d.act('adm', { action: 'removeUser', uid: 'boss' })).status, 403);
        assert.equal((await d.act('adm', { action: 'setRole', uid: 'boss', role: 'user' })).status, 403);
        assert.equal((await d.act('adm', { action: 'setApprovalRequired', value: false })).status, 403);
        assert.equal(d.db.data['domainAdmin/admins/member'], true);
        assert.equal(d.db.data['usernames/boss'], 'boss');
        assert.equal(d.db.data['domainAdmin/superadmin'], 'boss');
    });

    it('nobody can change their own access, the superadmin included', async () => {
        const d = await staffed();
        assert.equal((await d.act('boss', { action: 'removeUser', uid: 'boss' })).status, 400);
        assert.equal((await d.act('boss', { action: 'setRole', uid: 'boss', role: 'user' })).status, 400);
        assert.equal((await d.act('adm', { action: 'removeUser', uid: 'adm' })).status, 400);
        assert.equal((await d.act('adm', { action: 'setRole', uid: 'adm', role: 'user' })).status, 400);
        assert.equal(d.db.data['domainAdmin/superadmin'], 'boss');
        assert.equal(d.db.data['domainAdmin/admins/adm'], true);
    });

    it('the superadmin can demote and remove an admin', async () => {
        const d = await staffed();
        assert.equal((await d.act('boss', { action: 'setRole', uid: 'adm', role: 'user' })).status, 200);
        assert.equal(d.db.data['domainAdmin/admins/adm'], undefined);
        await d.act('boss', { action: 'setRole', uid: 'adm', role: 'admin' });
        assert.equal((await d.act('boss', { action: 'removeUser', uid: 'adm' })).status, 200);
        assert.equal(d.db.data['domainAdmin/admins/adm'], undefined);
        assert.equal((await d.users('adm')).status, 403);
    });

    it('someone without a mailbox cannot be made an admin', async () => {
        const d = await staffed();
        await d.setup('w1', 'one');
        assert.equal((await d.act('boss', { action: 'setRole', uid: 'w1', role: 'admin' })).status, 404);
        assert.equal((await d.act('boss', { action: 'setRole', uid: 'nobody', role: 'admin' })).status, 404);
        assert.equal(d.db.data['domainAdmin/admins/w1'], undefined);
    });
});

// ── Removing someone ─────────────────────────────────────────────────────────

describe('removing a member', () => {
    it('frees the address, ends the membership and keeps their stored mail', async () => {
        const d = await staffed();
        d.db.data['emails/member/m1/subject'] = 'kept';
        assert.equal((await d.act('boss', { action: 'removeUser', uid: 'member' })).status, 200);
        assert.equal(d.db.data['usernames/member'], undefined);
        assert.equal(d.db.data['users/member/profile'], undefined);
        assert.equal(d.db.data['userEmails/member_at_example_dot_org/uid'], undefined);
        assert.equal(d.db.data['emails/member/m1/subject'], 'kept');
        assert.equal((await d.users('boss')).body.users.some((u) => u.uid === 'member'), false);
    });

    it('the removed person has to be approved again to come back', async () => {
        const d = await staffed();
        await d.act('boss', { action: 'removeUser', uid: 'member' });
        assert.equal((await d.setup('member', 'member')).status, 202);
        assert.equal(d.db.data['usernames/member'], undefined);
    });

    it('does not free an address that now belongs to someone else', async () => {
        const d = await staffed();
        // A stale profile: the index already points at another person.
        d.db.data['usernames/member'] = 'adm';
        assert.equal((await d.act('boss', { action: 'removeUser', uid: 'member' })).status, 200);
        assert.equal(d.db.data['usernames/member'], 'adm');
    });
});

// ── Found in review ──────────────────────────────────────────────────────────

describe('ways around the gate that are closed', () => {
    it('removal frees every address that points at the person, and none lets them back in', async () => {
        const d = await staffed();
        // Two address changes at once used to leave two index entries.
        d.db.data['usernames/second'] = 'member';
        const res = await d.act('boss', { action: 'removeUser', uid: 'member' });
        assert.equal(res.status, 200);
        assert.deepEqual(res.body.usernames.sort(), ['member', 'second']);
        assert.equal(d.db.data['usernames/second'], undefined);
        assert.equal(d.db.data['usernames/member'], undefined);
        assert.equal((await d.setup('member', 'second')).status, 202);
        assert.equal(d.db.data['users/member/profile/username'], undefined);
    });

    it('holding an index entry without a mailbox does not skip the gate', async () => {
        const d = await staffed();
        d.db.data['usernames/leftover'] = 'stranger';
        assert.equal((await d.setup('stranger', 'leftover')).status, 202);
        assert.equal(d.db.data['users/stranger/profile/username'], undefined);
    });

    it('someone who deleted their own profile is still listed and can still be removed', async () => {
        const d = await staffed();
        await d.db.ref('users/member/profile').set(null);
        assert.ok((await d.users('boss')).body.users.some((u) => u.uid === 'member'));
        assert.equal((await d.act('boss', { action: 'removeUser', uid: 'member' })).status, 200);
        assert.equal(d.db.data['usernames/member'], undefined);
        assert.equal((await d.setup('member', 'member')).status, 202);
    });

    it('an approval is refused when the request changed after the administrator saw it', async () => {
        const d = domain();
        await d.setup('boss', 'boss');
        await d.setup('eve', 'eve.smith');
        await d.setup('eve', 'billing');
        const res = await d.act('boss', { action: 'approve', uid: 'eve', username: 'eve.smith' });
        assert.equal(res.status, 409);
        assert.equal(d.db.data['usernames/billing'], undefined);
        assert.equal(d.db.data['usernames/eve,smith'], undefined);
        assert.equal((await d.raw('adminAction', post({ action: 'approve', uid: 'eve' }), 'boss')).status, 409);
    });

    it('setting up directly settles a waiting request, so a late approval cannot move the mailbox', async () => {
        const d = domain();
        await d.setup('boss', 'boss');
        assert.equal((await d.setup('dan', 'dan-x')).status, 202);
        await d.act('boss', { action: 'setApprovalRequired', value: false });
        assert.equal((await d.setup('dan', 'dan-y')).status, 200);
        assert.equal(d.db.data['domainAdmin/pending/dan/username'], undefined);
        assert.equal((await d.act('boss', { action: 'approve', uid: 'dan', username: 'dan-x' })).status, 404);
        assert.equal(d.db.data['usernames/dan-y'], 'dan');
    });

    it('on a gated domain a member changing address waits for approval and keeps the old one meanwhile', async () => {
        const d = await staffed();
        assert.equal((await d.setup('member', 'treasurer')).status, 202);
        assert.equal(d.db.data['usernames/member'], 'member');
        assert.equal(d.db.data['usernames/treasurer'], undefined);
        assert.equal((await d.act('boss', { action: 'approve', uid: 'member' })).status, 200);
        assert.equal(d.db.data['usernames/treasurer'], 'member');
        assert.equal(d.db.data['usernames/member'], undefined);
        assert.equal(d.db.data['users/member/profile/username'], 'treasurer');
    });

    it('two approvals for the same address at once give it to one person only', async () => {
        const d = domain();
        await d.setup('boss', 'boss');
        await d.setup('a1', 'shared');
        await d.setup('a2', 'shared');
        const results = await Promise.all([
            d.act('boss', { action: 'approve', uid: 'a1', username: 'shared' }),
            d.act('boss', { action: 'approve', uid: 'a2', username: 'shared' })
        ]);
        assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
        const winner = d.db.data['usernames/shared'];
        const loser = winner === 'a1' ? 'a2' : 'a1';
        assert.equal(d.db.data[`users/${winner}/profile/username`], 'shared');
        assert.equal(d.db.data[`users/${loser}/profile/username`], undefined);
    });

    it('removal leaves another person\'s address mapping alone', async () => {
        const d = await staffed();
        d.db.data['usernames/member'] = 'adm';
        d.db.data['userEmails/member_at_example_dot_org/uid'] = 'adm';
        assert.equal((await d.act('boss', { action: 'removeUser', uid: 'member' })).status, 200);
        assert.equal(d.db.data['userEmails/member_at_example_dot_org/uid'], 'adm');
    });

    it('an administrator can clear the whole queue at once; a member cannot', async () => {
        const d = await staffed();
        await d.setup('w1', 'waiting1');
        await d.setup('w2', 'waiting2');
        assert.equal((await d.act('member', { action: 'rejectAll' })).status, 403);
        const res = await d.act('adm', { action: 'rejectAll' });
        assert.equal(res.status, 200);
        assert.equal(res.body.rejected, 2);
        assert.equal((await d.users('boss')).body.pending.length, 0);
    });
});

// ── Bad requests ─────────────────────────────────────────────────────────────

describe('malformed requests', () => {
    it('actions need POST, a known action and a plain uid', async () => {
        const d = await staffed();
        assert.equal((await d.raw('adminAction', get(), 'boss')).status, 405);
        assert.equal((await d.raw('adminAction', { httpMethod: 'POST', body: '{not json' }, 'boss')).status, 400);
        assert.equal((await d.act('boss', { action: 'explode', uid: 'member' })).status, 400);
        assert.equal((await d.act('boss', { action: 'setRole', uid: 'member', role: 'superadmin' })).status, 400);
        assert.equal((await d.act('boss', { action: 'setApprovalRequired', value: 'no' })).status, 400);
        for (const uid of [undefined, '', 'a/b', '../superadmin', 'a.b', 'a b', { x: 1 }, 'x'.repeat(200)]) {
            for (const action of ['approve', 'reject', 'setRole', 'removeUser']) {
                assert.equal((await d.act('boss', { action, uid, role: 'admin' })).status, 400, `${action} ${JSON.stringify(uid)}`);
            }
        }
        assert.equal(d.db.data['domainAdmin/superadmin'], 'boss');
    });

    it('an unexpected failure does not leak details', async () => {
        const db = fakeDatabase({});
        db.ref = () => { throw new Error('secret internal detail'); };
        const res = parse(await handleDomainAdmin('adminState', get(), tok('u1'), {}, fakeConfig('example.org', db)));
        assert.equal(res.status, 500);
        assert.equal(JSON.stringify(res.body).includes('secret'), false);
    });
});
