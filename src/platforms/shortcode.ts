// Konversi shortcode Instagram/Threads (base64 url-safe) <-> id numerik (pk). Murni, tanpa I/O.
const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

export const shortcodeToId = (code: string): string => {
    let id = 0n;
    for (const char of code) {
        const index = alphabet.indexOf(char);
        if (index < 0) {
            throw new Error(`Invalid shortcode "${code}".`);
        }
        id = id * 64n + BigInt(index);
    }
    return id.toString();
};

export const idToShortcode = (id: string): string => {
    let n = BigInt(id);
    let code = '';
    while (n > 0n) {
        code = alphabet[Number(n % 64n)] + code;
        n /= 64n;
    }
    return code;
};
