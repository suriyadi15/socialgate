// Pembantu bersama jalur posting: tahap sebelum permintaan pembuat postingan, dan diagnosa jawaban yang gagal.
import { HttpError } from './errors';

/** Nilai rahasia sesi (tiap nilai cookie plus token halaman) yang tidak boleh muncul di log atau pesan galat. */
export const secretsOf = (cookie: string | undefined, ...tokens: Array<string | undefined>): string[] =>
    [...tokens, ...(cookie ?? '').split(';').map((pair) => pair.slice(pair.indexOf('=') + 1).trim())].filter((v): v is string => !!v && v.length >= 4);

/**
 * Ringkasan jawaban yang gagal: status, content-type, ukuran, lalu potongan teks yang sudah dibersihkan.
 * Dari halaman HTML hanya teks yang tampil (isi script/style dan atribut dibuang), token panjang dan angka id disamarkan.
 * Murni.
 */
export const describeAnswer = (status: number, contentType: string | null, text: string, secrets: string[] = []): string => {
    let snippet = /<(?:!doctype|html|head|body|title)\b/i.test(text) ? text.replace(/<(script|style)\b[\s\S]*?(?:<\/\1>|$)/gi, ' ').replace(/<[^>]*>/g, ' ') : text;
    for (const secret of secrets) {
        snippet = snippet.replaceAll(secret, '[secret]');
    }
    snippet = snippet
        .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '[email]')
        .replace(/[\w+/=%:-]{20,}/g, '[token]')
        .replace(/\d{6,}/g, '[number]')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 160);
    return `HTTP ${status}, ${contentType?.split(';')[0] || 'no content-type'}, ${text.length} chars${snippet ? `: ${snippet}` : ', empty body'}`;
};

/**
 * Tempelkan ringkasan jawaban ke galat dan catat di log. Status galat tidak berubah: ringkasan ditambahkan sesudah
 * klasifikasi, supaya kata di halaman galat (mis. "session") tidak mengubah artinya.
 */
export const diagnosed = (error: HttpError, response: Response, text: string, secrets: string[]): HttpError => {
    const message = `${error.message} [${describeAnswer(response.status, response.headers.get('content-type'), text, secrets)}]`;
    console.warn(`[publish] ${message}`);
    return new HttpError(error.status, message);
};

/**
 * Langkah sebelum permintaan yang membuat postingan tidak bisa menerbitkan apa pun. Kegagalan yang tadinya 502 (dibaca
 * pemanggil sebagai "mungkin sudah terbit") dilaporkan 422: pasti gagal. Status lain (400, 413, 429, 503) tetap.
 */
export const beforeCreate = async <T>(platform: string, work: () => Promise<T>): Promise<T> => {
    try {
        return await work();
    } catch (error) {
        if (error instanceof HttpError && error.status !== 502) {
            throw error;
        }
        const reason = error instanceof HttpError ? error.message : `${(error as Error)?.name ?? 'Error'} while preparing the post.`;
        console.warn(`[publish] nothing was posted on ${platform}: ${reason}`);
        throw new HttpError(422, `Nothing was posted on ${platform}. ${reason}`);
    }
};
