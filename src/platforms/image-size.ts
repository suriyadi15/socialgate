// Dimensi gambar dari header PNG/JPEG, tanpa dependensi. Murni.
export const imageSize = (bytes: Uint8Array): { width: number; height: number } | undefined => {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    // PNG: signature 8 byte, lalu chunk IHDR (lebar, tinggi big-endian di offset 16 dan 20)
    if (bytes.length > 24 && view.getUint32(0) === 0x89504e47 && view.getUint32(4) === 0x0d0a1a0a) {
        return { width: view.getUint32(16), height: view.getUint32(20) };
    }
    // JPEG: cari marker SOFn (0xC0-0xCF kecuali C4, C8, CC)
    if (bytes.length > 4 && view.getUint16(0) === 0xffd8) {
        let offset = 2;
        while (offset + 9 < bytes.length) {
            if (bytes[offset] !== 0xff) {
                offset += 1;
                continue;
            }
            const marker = bytes[offset + 1];
            if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
                return { height: view.getUint16(offset + 5), width: view.getUint16(offset + 7) };
            }
            if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
                offset += 2;
                continue;
            }
            offset += 2 + view.getUint16(offset + 2);
        }
    }
    return undefined;
};
