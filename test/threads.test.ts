import { describe, expect, test } from 'bun:test';

import { createApp } from '../src/app';
import { buildDeleteForm, buildThreadsForm, mapThreadsError, ruploadParams, threadsTargetId } from '../src/platforms/threads-post';
import { idToShortcode, shortcodeToId } from '../src/platforms/shortcode';

const app = createApp('k');
const auth = { authorization: 'Bearer k' };

describe('shortcode', () => {
    test('round trip dengan data nyata Threads', () => {
        expect(shortcodeToId('DgXBiaUEnhC')).toBe('4041705953351071810');
        expect(idToShortcode('4041705953351071810')).toBe('DgXBiaUEnhC');
    });
    test('karakter tidak sah ditolak', () => {
        expect(() => shortcodeToId('ab$')).toThrow();
    });
});

describe('threads target', () => {
    test('menerima id, URL post, URL /t/ dan kode', () => {
        expect(threadsTargetId('4041705953351071810')).toBe('4041705953351071810');
        expect(threadsTargetId('https://www.threads.com/@suriyadi15/post/DgXBiaUEnhC')).toBe('4041705953351071810');
        expect(threadsTargetId('https://www.threads.net/t/DgXBiaUEnhC')).toBe('4041705953351071810');
        expect(threadsTargetId('DgXBiaUEnhC')).toBe('4041705953351071810');
    });
    test('host lain ditolak 400', () => {
        expect(() => threadsTargetId('https://x.com/a/status/1')).toThrow('Threads post URL');
    });
});

describe('threads form', () => {
    test('post biasa tanpa reply_id', () => {
        const form = buildThreadsForm({ text: 'halo' }, '1', 'sid');
        const info = JSON.parse(form.get('text_post_app_info')!);
        expect(form.get('caption')).toBe('halo');
        expect(form.get('publish_mode')).toBe('text_post');
        expect(info.reply_id).toBeUndefined();
        expect(info.entry_point).toBe('floating_create');
    });
    test('balasan memuat reply_id', () => {
        const form = buildThreadsForm({ text: 'halo', replyTo: 'https://www.threads.com/@a/post/DgXBiaUEnhC' }, '1', 'sid');
        const info = JSON.parse(form.get('text_post_app_info')!);
        expect(info.reply_id).toBe('4041705953351071810');
        expect(info.entry_point).toBe('create_reply');
    });
    test('form hapus', () => {
        const form = buildDeleteForm('123', { lsd: 'l', dtsg: 'd' });
        expect(JSON.parse(form.get('variables')!)).toEqual({ mediaID: '123' });
        expect(form.get('fb_api_req_friendly_name')).toBe('useBarcelonaDeletePostWWWMutation');
    });
});

describe('threads media', () => {
    test('form dengan media: tanpa publish_mode, dengan is_threads dan nav_chain', () => {
        const form = buildThreadsForm({ text: 'halo' }, '7', 'sid', true);
        expect(form.get('publish_mode')).toBeNull();
        expect(form.get('is_threads')).toBe('true');
        expect(form.get('nav_chain')).toContain('ig_text_feed_timeline');
        expect(form.get('upload_id')).toBe('7');
        expect(buildThreadsForm({ text: 'halo' }, '7', 'sid').get('publish_mode')).toBe('text_post');
    });
    test('params rupload gambar dan video', () => {
        expect(ruploadParams('image', '1', { width: 10, height: 20 })).toEqual({ is_sidecar: '0', is_threads: '1', media_type: 1, upload_id: '1', upload_media_height: 20, upload_media_width: 10 });
        expect(ruploadParams('video', '1', { width: 10, height: 20 })).toMatchObject({ extract_cover_frame: '1', media_type: 2 });
    });
    test('route: banyak media dan teks kosong ditolak 400', async () => {
        const cfg = { 'x-gate-config': JSON.stringify({ THREADS_COOKIE: 'sessionid=a' }) };
        const many = await app.request('/threads/post', { method: 'POST', headers: { ...auth, ...cfg, 'content-type': 'application/json' }, body: JSON.stringify({ text: 'a', media: [{ url: 'https://x.test/1.jpg' }, { url: 'https://x.test/2.jpg' }] }) });
        expect(many.status).toBe(400);
        const empty = await app.request('/threads/post', { method: 'POST', headers: { ...auth, ...cfg, 'content-type': 'application/json' }, body: JSON.stringify({ text: ' ' }) });
        expect(empty.status).toBe(400);
    });
});

describe('threads error mapping', () => {
    test('status', () => {
        expect(mapThreadsError(403, { message: 'login_required' }).status).toBe(503);
        expect(mapThreadsError(429, { message: 'x' }).status).toBe(429);
        expect(mapThreadsError(400, { message: 'Media not found' }).status).toBe(404);
        expect(mapThreadsError(400, { message: 'duplicate' }).status).toBe(409);
        expect(mapThreadsError(400, { message: 'feedback_required' }).status).toBe(422);
        expect(mapThreadsError(500, {}).status).toBe(502);
    });
});

describe('threads routes', () => {
    test('503 tanpa cookie', async () => {
        const res = await app.request('/threads/post', { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ text: 'halo' }) });
        expect(res.status).toBe(503);
    });
    test('400 teks kosong dan body salah', async () => {
        const cfg = { 'x-gate-config': JSON.stringify({ THREADS_COOKIE: 'sessionid=a' }) };
        const empty = await app.request('/threads/post', { method: 'POST', headers: { ...auth, ...cfg, 'content-type': 'application/json' }, body: JSON.stringify({ text: ' ' }) });
        expect(empty.status).toBe(400);
        const bad = await app.request('/threads/post', { method: 'POST', headers: { ...auth, ...cfg, 'content-type': 'application/json' }, body: JSON.stringify({ text: 1 }) });
        expect(bad.status).toBe(400);
    });
});
