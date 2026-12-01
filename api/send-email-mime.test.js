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
