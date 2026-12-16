import { describe, expect, test } from 'bun:test';

import { imageSize } from '../src/platforms/image-size';
import { buildClipsForm, buildConfigureForm, buildSidecarBody, captionDropped, feedAspectOk, photoRuploadParams, reelRuploadParams, ruploadHeaders } from '../src/platforms/instagram-post';
import { jazoestOf } from '../src/platforms/meta-web';
import { mp4Info } from '../src/platforms/mp4-info';

const box = (type: string, payload: Uint8Array): Uint8Array => {
    const out = new Uint8Array(8 + payload.length);
    new DataView(out.buffer).setUint32(0, out.length);
    out.set(new TextEncoder().encode(type), 4);
    out.set(payload, 8);
    return out;
};
const concat = (...parts: Uint8Array[]) => {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) {
        out.set(p, at);
        at += p.length;
    }
    return out;
};

describe('imageSize', () => {
    test('PNG', () => {
        const png = new Uint8Array(33);
        const v = new DataView(png.buffer);
        v.setUint32(0, 0x89504e47);
        v.setUint32(4, 0x0d0a1a0a);
        v.setUint32(16, 1080);
        v.setUint32(20, 1350);
        expect(imageSize(png)).toEqual({ width: 1080, height: 1350 });
    });
    test('JPEG dengan segmen APP0 lalu SOF0', () => {
        const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x02, 0x58, 0x01, 0xf4, 0x03, 0x01, 0x22, 0x00]);
        expect(imageSize(jpeg)).toEqual({ width: 500, height: 600 });
    });
    test('bukan gambar', () => {
        expect(imageSize(new Uint8Array([1, 2, 3, 4, 5, 6]))).toBeUndefined();
    });
});

describe('mp4Info', () => {
    test('moov dengan mvhd dan tkhd', () => {
        const mvhd = new Uint8Array(100);
        const mv = new DataView(mvhd.buffer);
        mv.setUint32(12, 1000); // timescale
        mv.setUint32(16, 4000); // durasi
        const tkhd = new Uint8Array(84);
        const tk = new DataView(tkhd.buffer);
        tk.setUint32(76, 720 * 65_536);
        tk.setUint32(80, 1280 * 65_536);
        const moov = box('moov', concat(box('mvhd', mvhd), box('trak', box('tkhd', tkhd))));
        expect(mp4Info(concat(box('ftyp', new Uint8Array(8)), moov))).toEqual({ width: 720, height: 1280, durationMs: 4000 });
    });
    test('tanpa moov', () => {
        expect(mp4Info(box('ftyp', new Uint8Array(8)))).toBeUndefined();
    });
});

describe('instagram builders', () => {
    test('rasio feed', () => {
        expect(feedAspectOk(1080, 1350)).toBe(true);
        expect(feedAspectOk(1080, 1080)).toBe(true);
        expect(feedAspectOk(1920, 1080)).toBe(true);
        expect(feedAspectOk(1000, 2000)).toBe(false);
    });
    test('params rupload foto dan reel', () => {
        expect(photoRuploadParams('1', { width: 1080, height: 1350 })).toMatchObject({ share_type: 'feed', media_type: 1, upload_media_height: 1350 });
        expect(photoRuploadParams('1', { width: 360, height: 640 }, 2)).not.toHaveProperty('share_type');
        const reel = reelRuploadParams('1', { width: 720, height: 1280, durationMs: 4000 });
        expect(reel).toMatchObject({ is_clips_video: '1', media_type: 2, upload_media_duration_ms: 4000 });
        expect(reel.video_edit_params).toMatchObject({ crop_width: 720, crop_height: 1280, trim_end: 4 });
    });
    test('header rupload', () => {
        const h = ruploadHeaders('1', 99, 'image/jpeg', { a: 1 }, 'REV', 'S');
        expect(h['x-entity-name']).toBe('fb_uploader_1');
        expect(h['x-instagram-ajax']).toBe('REV');
        expect(JSON.parse(h['x-instagram-rupload-params'])).toEqual({ a: 1 });
        expect(h).not.toHaveProperty('x-csrftoken'); // tidak ada di request browser, memicu CORS
    });
    test('carousel: params tanpa share_type dan body JSON sidecar', () => {
        expect(photoRuploadParams('1', { width: 1080, height: 1080 }, 1, true)).not.toHaveProperty('share_type');
        const body = JSON.parse(buildSidecarBody(['a', 'b'], 'hai', { dtsg: 'ab' }, '9'));
        expect(body.children_metadata).toEqual([{ upload_id: 'a' }, { upload_id: 'b' }]);
        expect(body).toMatchObject({ caption: 'hai', client_sidecar_id: '9', media_share_flow: 'creation_flow', fb_dtsg: 'ab' });
        expect(body.jazoest).toBe(jazoestOf('ab'));
    });
    test('form configure dan clips', () => {
        const f = buildConfigureForm('7', 'hai', { dtsg: 'ab' });
        expect(f.get('upload_id')).toBe('7');
        expect(f.get('jazoest')).toBe(jazoestOf('ab'));
        const c = buildClipsForm('7', 'hai', { dtsg: 'ab', lsd: 'L', rev: '55', hsi: '66' });
        expect(c.get('__user')).toBe('0');
        expect(c.get('lsd')).toBe('L');
        expect(c.get('__rev')).toBe('55');
        expect(c.get('signed_body')).toStartWith('SIGNATURE.{');
        expect(JSON.parse(c.get('signed_body')!.slice('SIGNATURE.'.length))).toMatchObject({ caption: 'hai', upload_id: '7', disable_oa_reuse: false });
        expect(c.get('qpl_active_flow_ids')).toBe('379199405');
    });
});

describe('caption yang dibuang Instagram', () => {
    test('media lengkap tanpa caption dianggap dibuang', () => {
        expect(captionDropped({ id: '1', caption_is_edited: false }, 'halo')).toBe(true);
        expect(captionDropped({ id: '1', caption: null }, 'halo')).toBe(true);
    });
    test('caption ada, teks kosong, atau jawaban ringkas tidak dianggap dibuang', () => {
        expect(captionDropped({ id: '1', caption: { text: 'halo' }, caption_is_edited: false }, 'halo')).toBe(false);
        expect(captionDropped({ id: '1', caption_is_edited: false }, '  ')).toBe(false);
        expect(captionDropped({ id: '1', code: 'x' }, 'halo')).toBe(false);
    });
});
