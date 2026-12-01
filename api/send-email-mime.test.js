'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
    buildRawMime,
    formatRfcMessageId,
    formatReferences,
    stripTrackingAndUnresolvedCid,
    handleSendEmail,
    storeEmailForUser
} = require('./api.js');

const CRLF = String.fromCharCode(13, 10);

// Split a raw message into unfolded headers and a body.
function parseRaw(raw) {
    const split = raw.indexOf(CRLF + CRLF);
    const headerText = raw.slice(0, split).replace(new RegExp(CRLF + '[ \\t]+', 'g'), ' ');
    const headers = {};
    for (const line of headerText.split(CRLF)) {
        const colon = line.indexOf(':');
        headers[line.slice(0, colon).toLowerCase()] = line.slice(colon + 1).trim();
    }
    return { headers, headerLines: raw.slice(0, split).split(CRLF), body: raw.slice(split + 4) };
}

function partsOf(parsed) {
    const boundary = /boundary="([^"]+)"/.exec(parsed.headers['content-type'])[1];
    return parsed.body.split(`--${boundary}`).slice(1, -1).map((chunk) => {
        const part = parseRaw(chunk.replace(new RegExp('^' + CRLF), ''));
        return { type: part.headers['content-type'], text: Buffer.from(part.body, 'base64').toString('utf8') };
    });
}

const base = {
    from: 'seth@example.com',
    to: 'iris@elsewhere.org',
    subject: 'Re: Intro',
    dateHeader: 'Mon, 30 Nov 2026 03:32:16 GMT',
    messageIdHeader: '<abc@example.com>'
};

describe('buildRawMime', () => {
    it('sends plain and html alternatives, plain first', () => {
        const raw = buildRawMime({ ...base, plainBody: 'Wednesday works.\n\n> Do you have time?', htmlBody: '<div>Wednesday works.</div><blockquote>Do you have time?</blockquote>' });
        const parsed = parseRaw(raw);
        assert.match(parsed.headers['content-type'], /^multipart\/alternative; boundary="/);
        const parts = partsOf(parsed);
        assert.equal(parts.length, 2);
        assert.match(parts[0].type, /^text\/plain/);
        assert.equal(parts[0].text, 'Wednesday works.\n\n> Do you have time?');
        assert.match(parts[1].type, /^text\/html/);
        assert.equal(parts[1].text, '<div>Wednesday works.</div><blockquote>Do you have time?</blockquote>');
    });

    it('is a single text/plain part without html', () => {
        const parsed = parseRaw(buildRawMime({ ...base, plainBody: 'hello' }));
        assert.match(parsed.headers['content-type'], /^text\/plain/);
        assert.equal(Buffer.from(parsed.body, 'base64').toString('utf8'), 'hello');
    });

    it('stores a local plain copy readable as it is', () => {
        const raw = buildRawMime({ ...base, plainBody: 'héllo\nline two', plainAsIs: true, inReplyTo: '<m2@elsewhere.org>' });
        const parsed = parseRaw(raw);
        assert.equal(parsed.headers['content-transfer-encoding'], '8bit');
        assert.equal(parsed.headers['in-reply-to'], '<m2@elsewhere.org>');
        assert.equal(parsed.body, 'héllo\nline two');
    });

    it('carries the threading headers', () => {
        const parsed = parseRaw(buildRawMime({
            ...base, plainBody: 'x',
            inReplyTo: '<m2@elsewhere.org>', references: '<m1@elsewhere.org> <m2@elsewhere.org>'
        }));
        assert.equal(parsed.headers['in-reply-to'], '<m2@elsewhere.org>');
        assert.equal(parsed.headers['references'], '<m1@elsewhere.org> <m2@elsewhere.org>');
    });

    it('keeps every line within the 998 character limit for a long thread', () => {
        const ids = Array.from({ length: 20 }, (_, i) => `<${'x'.repeat(70)}${i}@elsewhere.org>`).join(' ');
        const raw = buildRawMime({ ...base, plainBody: 'y'.repeat(5000), htmlBody: '<p>' + 'z'.repeat(5000) + '</p>', references: ids });
        for (const line of raw.split(CRLF)) assert.ok(line.length <= 998, `line of ${line.length}`);
        assert.equal(parseRaw(raw).headers['references'], ids);
    });

    it('cannot be given an extra header through the subject', () => {
        const parsed = parseRaw(buildRawMime({ ...base, subject: `hi${CRLF}Bcc: victim@elsewhere.org`, plainBody: 'x' }));
        assert.equal(parsed.headers['bcc'], undefined);
        assert.equal(parsed.headerLines.filter((l) => /^bcc:/i.test(l)).length, 0);
    });

    it('encodes a subject that is not ASCII, and it decodes back', () => {
        const subject = 'Re: Café ☕ meeting — ' + 'é'.repeat(60);
        const parsed = parseRaw(buildRawMime({ ...base, subject, plainBody: 'x' }));
        for (const line of parsed.headerLines) {
            assert.match(line, /^[\x20-\x7e]*$/);
            assert.ok(line.length <= 76, `header line of ${line.length}`);
        }
        const decoded = parsed.headers['subject'].split(' ')
            .map((word) => Buffer.from(/^=\?UTF-8\?B\?(.*)\?=$/.exec(word)[1], 'base64').toString('utf8')).join('');
        assert.equal(decoded, subject);
    });
});

describe('reply header values', () => {
    it('wraps a bare message id and rejects anything that could break the header', () => {
        assert.equal(formatRfcMessageId('m1@elsewhere.org'), '<m1@elsewhere.org>');
        assert.equal(formatRfcMessageId('<m1@elsewhere.org>'), '<m1@elsewhere.org>');
        assert.equal(formatRfcMessageId(`<m1@elsewhere.org>${CRLF}Bcc: a@b.c`), '<m1@elsewhere.orgBcc:a@b.c>');
        assert.equal(formatRfcMessageId(''), '');
        assert.equal(formatRfcMessageId(undefined), '');
    });

    it('keeps only well-formed ids in References', () => {
        assert.equal(formatReferences(`<a@x> junk${CRLF}Bcc: v@x <b@x>`), '<a@x> <b@x>');
        assert.equal(formatReferences(''), '');
    });

    it('drops beacons and cid images from sent html, keeps real images', () => {
        const html = '<p>hi</p><img src="cid:logo123"><img src="https://t.example/p.gif" width="1" height="1"><img src="https://example.com/photo.jpg" width="400">';
        assert.equal(stripTrackingAndUnresolvedCid(html), '<p>hi</p><img src="https://example.com/photo.jpg" width="400">');
    });

    it('keeps images whose size merely starts with 1, and catches unquoted cid', () => {
        const keep = '<img src="logo.png" width="120" height="150"><img height="18" width="16" src=a.png><img data-src="cid:z" src="ok.png">';
        assert.equal(stripTrackingAndUnresolvedCid(keep), keep);
        assert.equal(stripTrackingAndUnresolvedCid('<img src=cid:x><img src="CID:y" alt="a"><img src="t" width="1px" height="0">'), '');
    });
});

// ── sendEmail through the handler ────────────────────────────────────────────

function fakeDatabase(initial = {}) {
    const data = { ...initial };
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
    const write = (p, v) => {
        for (const k of Object.keys(data)) if (k === p || k.startsWith(`${p}/`)) delete data[k];
        if (v !== null && v !== undefined) data[p] = v;
    };
    const ref = (p = '') => ({
        once: async () => {
            const v = read(p);
            return { exists: () => v !== null && v !== undefined, val: () => v };
        },
        set: async (v) => write(p, v),
        update: async (updates) => {
            for (const [k, v] of Object.entries(updates)) write(p ? `${p}/${k}` : k, v);
        },
        transaction: async (fn) => write(p, fn(read(p)))
    });
    return { data, ref };
}

function fakeConfig(db) {
    const sesCalls = [];
    const s3Calls = [];
    return {
        domain: 'example.com',
        s3BucketName: 'test-bucket',
        firebaseApp: { database: () => db },
        s3Client: { send: async (cmd) => { s3Calls.push(cmd); return {}; } },
        sesClient: { send: async (cmd) => { sesCalls.push(cmd); return { MessageId: 'ses-1' }; } },
        sesCalls,
        s3Calls
    };
}

const seed = () => fakeDatabase({
    'usernames/seth': 'u1', 'users/u1/profile': { username: 'seth', email: 'seth@example.com' },
    'usernames/bob': 'u2', 'users/u2/profile': { username: 'bob', email: 'bob@example.com' }
});
const post = (body) => ({ body: JSON.stringify(body), isBase64Encoded: false });

describe('sendEmail with a reply', () => {
    const reply = {
        to: 'iris@elsewhere.org',
        subject: 'Re: Intro',
        body: 'Wednesday works.\n\n> Do you have time on Wed?',
        htmlBody: '<div dir="ltr">Wednesday works.</div><blockquote>Do you have time on Wed?</blockquote>',
        inReplyTo: '<m2@elsewhere.org>',
        references: '<m1@elsewhere.org> <m2@elsewhere.org>'
    };

    it('goes out as a raw message with both bodies and the thread headers', async () => {
        const db = seed();
        const config = fakeConfig(db);
        const res = await handleSendEmail(post(reply), { uid: 'u1' }, {}, config);
        assert.equal(res.statusCode, 200);
        assert.equal(config.sesCalls.length, 1);
        const cmd = config.sesCalls[0];
        assert.equal(cmd.constructor.name, 'SendRawEmailCommand');
        assert.deepEqual(cmd.input.Destinations, ['iris@elsewhere.org']);
        assert.equal(cmd.input.Source, 'seth@example.com');
        const parsed = parseRaw(Buffer.from(cmd.input.RawMessage.Data).toString('utf8'));
        assert.equal(parsed.headers['to'], 'iris@elsewhere.org');
        assert.equal(parsed.headers['subject'], 'Re: Intro');
        assert.equal(parsed.headers['in-reply-to'], '<m2@elsewhere.org>');
        assert.equal(parsed.headers['references'], '<m1@elsewhere.org> <m2@elsewhere.org>');
        const parts = partsOf(parsed);
        assert.equal(parts[0].text, reply.body);
        assert.equal(parts[1].text, reply.htmlBody);
        const sent = Object.entries(db.data).filter(([k]) => k.startsWith('sent/u1/'));
        assert.equal(sent.length, 1);
        assert.equal(sent[0][1].contentType, 'text/html');
    });

    it('still sends a plain message the old way', async () => {
        const config = fakeConfig(seed());
        const res = await handleSendEmail(post({ to: 'iris@elsewhere.org', subject: 'hello', body: 'hi' }), { uid: 'u1' }, {}, config);
        assert.equal(res.statusCode, 200);
        assert.equal(config.sesCalls[0].constructor.name, 'SendEmailCommand');
        assert.equal(config.sesCalls[0].input.Message.Body.Text.Data, 'hi');
    });

    it('threads on In-Reply-To alone when no References came with it', async () => {
        const config = fakeConfig(seed());
        await handleSendEmail(post({ ...reply, references: undefined }), { uid: 'u1' }, {}, config);
        const parsed = parseRaw(Buffer.from(config.sesCalls[0].input.RawMessage.Data).toString('utf8'));
        assert.equal(parsed.headers['references'], '<m2@elsewhere.org>');
    });

    it('delivers an html reply to a mailbox on the same domain without SES', async () => {
        const db = seed();
        const config = fakeConfig(db);
        const res = await handleSendEmail(post({ ...reply, to: 'bob@example.com' }), { uid: 'u1' }, {}, config);
        assert.equal(res.statusCode, 200);
        assert.equal(config.sesCalls.length, 0);
        const inbox = Object.entries(db.data).filter(([k]) => k.startsWith('emails/u2/'));
        // A plain message to the same domain is stored without a transfer encoding to undo.
        const plainConfig = fakeConfig(seed());
        await handleSendEmail(post({ to: 'bob@example.com', subject: 'hi', body: 'plain text here' }), { uid: 'u1' }, {}, plainConfig);
        const rawPut = plainConfig.s3Calls.map((c) => String(c.input.Body)).find((b) => b.startsWith('From: '));
        assert.ok(rawPut.endsWith('\r\n\r\nplain text here'), rawPut);
        assert.equal(inbox.length, 1);
        assert.match(inbox[0][1].headers.content_type, /^text\/html/);
        assert.equal(inbox[0][1].headers.references, '<m1@elsewhere.org> <m2@elsewhere.org>');
    });
});

describe('stored headers a reply needs', () => {
    it('keeps References and Reply-To on an incoming mail', async () => {
        const db = seed();
        const config = fakeConfig(db);
        await storeEmailForUser('bob', 'msg-1', {
            from: 'Iris <iris@elsewhere.org>',
            to: 'bob@example.com',
            subject: 'Intro',
            body: 'hello',
            headers: {
                'content-type': 'text/plain; charset=UTF-8',
                'message-id': '<m2@elsewhere.org>',
                'references': '<m1@elsewhere.org>',
                'reply-to': 'Noam <noam@elsewhere.org>'
            }
        }, config);
        const stored = Object.entries(db.data).filter(([k]) => k.startsWith('emails/u2/'));
        assert.equal(stored.length, 1);
        assert.equal(stored[0][1].headers.message_id, '<m2@elsewhere.org>');
        assert.equal(stored[0][1].headers.references, '<m1@elsewhere.org>');
        assert.equal(stored[0][1].headers.reply_to, 'Noam <noam@elsewhere.org>');
    });
});

describe('sendEmail to several people', () => {
    const { parseRecipients } = require('./api.js');
    const sentOf = (db) => Object.entries(db.data).filter(([k]) => k.startsWith('sent/u1/'));
    const inboxOf = (db, uid) => Object.entries(db.data).filter(([k]) => k.startsWith(`emails/${uid}/`));

    it('splits an address list without splitting inside names', () => {
        const parsed = parseRecipients('"Teije, Iris ten" <iris@elsewhere.org>, Noam <noam@elsewhere.org>; matt@third.net, IRIS@elsewhere.org,');
        assert.deepEqual(parsed.addresses, ['iris@elsewhere.org', 'noam@elsewhere.org', 'matt@third.net']);
        assert.deepEqual(parsed.invalid, []);
        assert.deepEqual(parseRecipients(['a@x.org', 'b@x.org']).addresses, ['a@x.org', 'b@x.org']);
        assert.deepEqual(parseRecipients(undefined), { addresses: [], invalid: [] });
    });

    it('reports an entry that is not one address instead of dropping it', () => {
        assert.deepEqual(parseRecipients('bob, eve@x.org').invalid, ['bob']);
        assert.deepEqual(parseRecipients('a@x.org b@x.org').invalid, ['a@x.org b@x.org']);
        assert.equal(parseRecipients(`a@x.org${CRLF}Bcc: v@x.org`).addresses.length, 0);
    });

    it('sends one message to everyone in To and Cc', async () => {
        const db = seed();
        const config = fakeConfig(db);
        const res = await handleSendEmail(post({
            to: 'Iris <iris@elsewhere.org>, noam@elsewhere.org', cc: 'matt@third.net, iris@elsewhere.org',
            subject: 'Re: Intro', body: 'See you all Wednesday.', inReplyTo: '<m2@elsewhere.org>'
        }), { uid: 'u1' }, {}, config);
        assert.equal(res.statusCode, 200);
        assert.equal(config.sesCalls.length, 1);
        const cmd = config.sesCalls[0];
        assert.equal(cmd.constructor.name, 'SendRawEmailCommand');
        assert.deepEqual(cmd.input.Destinations, ['iris@elsewhere.org', 'noam@elsewhere.org', 'matt@third.net']);
        const parsed = parseRaw(Buffer.from(cmd.input.RawMessage.Data).toString('utf8'));
        assert.equal(parsed.headers['to'], 'iris@elsewhere.org, noam@elsewhere.org');
        assert.equal(parsed.headers['cc'], 'matt@third.net');
        assert.equal(parsed.headers['bcc'], undefined);
        const sent = sentOf(db);
        assert.equal(sent.length, 1);
        assert.equal(sent[0][1].to, 'iris@elsewhere.org, noam@elsewhere.org');
        assert.equal(sent[0][1].cc, 'matt@third.net');
        const reply = JSON.parse(res.body);
        assert.equal(`sent/u1/${reply.sentId}`, sent[0][0]);
        assert.equal(reply.timestamp, sent[0][1].timestamp);
        assert.equal(db.data['users/u1/emailCounts/sent'], 1);
    });

    it('a plain message to two people names both in its headers', async () => {
        const config = fakeConfig(seed());
        await handleSendEmail(post({ to: 'iris@elsewhere.org, noam@elsewhere.org', subject: 'hi', body: 'hello' }), { uid: 'u1' }, {}, config);
        assert.equal(config.sesCalls[0].constructor.name, 'SendRawEmailCommand');
        assert.equal(parseRaw(Buffer.from(config.sesCalls[0].input.RawMessage.Data).toString('utf8')).headers['to'], 'iris@elsewhere.org, noam@elsewhere.org');
    });

    it('delivers a mailbox on this domain directly and everyone else through SES, once each', async () => {
        const db = seed();
        const config = fakeConfig(db);
        const res = await handleSendEmail(post({
            to: 'iris@elsewhere.org', cc: 'Bob@Example.com', subject: 'Re: Intro', body: 'hello both', htmlBody: '<div>hello both</div>'
        }), { uid: 'u1' }, {}, config);
        assert.equal(res.statusCode, 200);
        assert.equal(config.sesCalls.length, 1);
        assert.deepEqual(config.sesCalls[0].input.Destinations, ['iris@elsewhere.org']);
        const inbox = inboxOf(db, 'u2');
        assert.equal(inbox.length, 1);
        assert.equal(inbox[0][1].to, 'iris@elsewhere.org');
        assert.equal(inbox[0][1].cc, 'Bob@Example.com');
        assert.equal(inbox[0][1].headers.message_id, '<ses-1@email.amazonses.com>');
        assert.equal(sentOf(db).length, 1);
        assert.equal(JSON.parse(res.body).messageId, 'ses-1');
    });

    it('delivers to two mailboxes on this domain without SES', async () => {
        const db = seed();
        db.data['usernames/carol'] = 'u3';
        db.data['users/u3/profile'] = { username: 'carol', email: 'carol@example.com' };
        const config = fakeConfig(db);
        const res = await handleSendEmail(post({ to: 'bob@example.com, carol@example.com', subject: 'hi', body: 'team note' }), { uid: 'u1' }, {}, config);
        assert.equal(res.statusCode, 200);
        assert.equal(config.sesCalls.length, 0);
        assert.equal(inboxOf(db, 'u2').length, 1);
        assert.equal(inboxOf(db, 'u3').length, 1);
        assert.equal(inboxOf(db, 'u3')[0][1].to, 'bob@example.com, carol@example.com');
        assert.equal(sentOf(db).length, 1);
    });

    it('sends nothing when one mailbox on this domain does not exist', async () => {
        const db = seed();
        const config = fakeConfig(db);
        const res = await handleSendEmail(post({ to: 'iris@elsewhere.org, bob@example.com', cc: 'nobody@example.com', subject: 'hi', body: 'x' }), { uid: 'u1' }, {}, config);
        assert.equal(res.statusCode, 404);
        assert.match(JSON.parse(res.body).error, /nobody@example\.com/);
        assert.equal(config.sesCalls.length, 0);
        assert.equal(inboxOf(db, 'u2').length, 0);
        assert.equal(sentOf(db).length, 0);
    });

    it('refuses the whole message when any entry is not an address', async () => {
        for (const bad of [{ to: 'iris@elsewhere.org, bob' }, { to: 'iris@elsewhere.org', cc: 'not an address' }, { to: `iris@elsewhere.org${CRLF}Bcc: v@x.org` }, { to: ' , ' }]) {
            const db = seed();
            const config = fakeConfig(db);
            const res = await handleSendEmail(post({ subject: 'hi', body: 'x', ...bad }), { uid: 'u1' }, {}, config);
            assert.equal(res.statusCode, 400, JSON.stringify(bad));
            assert.equal(config.sesCalls.length, 0);
            assert.equal(sentOf(db).length, 0);
        }
    });

    it('caps the number of recipients', async () => {
        const config = fakeConfig(seed());
        const many = Array.from({ length: 51 }, (_, i) => `p${i}@elsewhere.org`).join(', ');
        const res = await handleSendEmail(post({ to: many, subject: 'hi', body: 'x' }), { uid: 'u1' }, {}, config);
        assert.equal(res.statusCode, 400);
        assert.equal(config.sesCalls.length, 0);
    });

    it('keeps a long recipient list inside the header line limit', () => {
        const to = Array.from({ length: 50 }, (_, i) => `person-number-${i}@a-rather-long-domain-name.example.org`).join(', ');
        const raw = buildRawMime({ ...base, to, cc: to, plainBody: 'x' });
        for (const line of raw.split(CRLF)) assert.ok(line.length <= 998, `line of ${line.length}`);
        assert.equal(parseRaw(raw).headers['to'], to);
        assert.equal(parseRaw(raw).headers['cc'], to);
    });
});

describe('sendEmail when something fails after the message has gone', () => {
    const sentOf = (db) => Object.entries(db.data).filter(([k]) => k.startsWith('sent/u1/'));
    const failingS3 = (config, match) => {
        const real = config.s3Client.send;
        config.s3Client.send = async (cmd) => {
            if (match(String(cmd.input.Key))) throw new Error('s3 down');
            return real(cmd);
        };
    };

    it('still answers 200 once SES has sent, and names the mailbox it could not write to', async () => {
        const db = seed();
        db.data['usernames/carol'] = 'u3';
        db.data['users/u3/profile'] = { username: 'carol', email: 'carol@example.com' };
        const config = fakeConfig(db);
        failingS3(config, (key) => key.startsWith('emails/u2/'));
        const res = await handleSendEmail(post({ to: 'iris@elsewhere.org, bob@example.com, carol@example.com', subject: 'hi', body: 'x' }), { uid: 'u1' }, {}, config);
        assert.equal(res.statusCode, 200);
        assert.deepEqual(JSON.parse(res.body).undelivered, ['bob@example.com']);
        assert.equal(config.sesCalls.length, 1);
        assert.equal(Object.keys(db.data).filter((k) => k.startsWith('emails/u3/')).length, 1);
        assert.equal(sentOf(db).length, 1);
    });

    it('does not ask for a resend when only the Sent record fails', async () => {
        const db = seed();
        const config = fakeConfig(db);
        failingS3(config, (key) => key.startsWith('sent/'));
        const res = await handleSendEmail(post({ to: 'iris@elsewhere.org, bob@example.com', subject: 'hi', body: 'x' }), { uid: 'u1' }, {}, config);
        assert.equal(res.statusCode, 200);
        const reply = JSON.parse(res.body);
        assert.equal(reply.sentId, undefined);
        assert.equal(reply.undelivered, undefined);
        assert.equal(Object.keys(db.data).filter((k) => k.startsWith('emails/u2/')).length, 1);
    });

    it('says so, and is safe to retry, when a same-domain message reached nobody', async () => {
        const db = seed();
        const config = fakeConfig(db);
        failingS3(config, (key) => key.startsWith('emails/u2/'));
        const res = await handleSendEmail(post({ to: 'bob@example.com', subject: 'hi', body: 'x' }), { uid: 'u1' }, {}, config);
        assert.equal(res.statusCode, 500);
        assert.equal(sentOf(db).length, 0);
        assert.equal(Object.keys(db.data).filter((k) => k.startsWith('emails/u2/')).length, 0);
    });

    it('refuses an address with a control character', async () => {
        const config = fakeConfig(seed());
        const res = await handleSendEmail(post({ to: `ir${String.fromCharCode(1)}is@elsewhere.org`, subject: 'hi', body: 'x' }), { uid: 'u1' }, {}, config);
        assert.equal(res.statusCode, 400);
        assert.equal(config.sesCalls.length, 0);
    });
});
