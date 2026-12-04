import { createHmac } from 'node:crypto';

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** RFC 4648 base32: huruf besar/kecil diterima, padding dan spasi boleh. */
export const base32Decode = (text: string): Buffer => {
    const clean = text.toUpperCase().replace(/[=\s]/g, '');
    let bits = 0;
    let value = 0;
    const out: number[] = [];
    for (const char of clean) {
        const index = alphabet.indexOf(char);
        if (index < 0) {
            throw new Error(`karakter base32 tidak valid: "${char}"`);
        }
        value = (value << 5) | index;
        bits += 5;
        if (bits >= 8) {
            out.push((value >>> (bits - 8)) & 0xff);
            bits -= 8;
        }
    }
    if (out.length === 0) {
        throw new Error('secret base32 kosong');
    }
    return Buffer.from(out);
};

/** TOTP RFC 6238 (SHA-1): 6 digit, periode 30 detik. */
export const totpNow = (secret: string, at: number = Date.now(), digits = 6, period = 30): string => {
    const counter = Math.floor(at / 1000 / period);
    const buffer = Buffer.alloc(8);
    buffer.writeUInt32BE(Math.floor(counter / 2 ** 32), 0);
    buffer.writeUInt32BE(counter % 2 ** 32, 4);
    const digest = createHmac('sha1', base32Decode(secret)).update(buffer).digest();
    const offset = digest[digest.length - 1] & 0x0f;
    const binary = ((digest[offset]! & 0x7f) << 24) | (digest[offset + 1]! << 16) | (digest[offset + 2]! << 8) | digest[offset + 3]!;
    return (binary % 10 ** digits).toString().padStart(digits, '0');
};
