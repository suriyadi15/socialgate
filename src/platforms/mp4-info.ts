// Lebar, tinggi, dan durasi MP4 dari box moov/mvhd/tkhd, tanpa dependensi. Murni.
export type Mp4Info = { width: number; height: number; durationMs: number };

type Box = { type: string; start: number; end: number; payload: number };

const boxes = (view: DataView, from: number, to: number): Box[] => {
    const out: Box[] = [];
    let offset = from;
    while (offset + 8 <= to) {
        let size = view.getUint32(offset);
        const type = String.fromCodePoint(view.getUint8(offset + 4), view.getUint8(offset + 5), view.getUint8(offset + 6), view.getUint8(offset + 7));
        let header = 8;
        if (size === 1 && offset + 16 <= to) {
            size = Number(view.getBigUint64(offset + 8));
            header = 16;
        } else if (size === 0) {
            size = to - offset;
        }
        if (size < header || offset + size > to) {
            break;
        }
        out.push({ type, start: offset, end: offset + size, payload: offset + header });
        offset += size;
    }
    return out;
};

export const mp4Info = (bytes: Uint8Array): Mp4Info | undefined => {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const moov = boxes(view, 0, bytes.length).find((b) => b.type === 'moov');
    if (!moov) {
        return undefined;
    }
    const inner = boxes(view, moov.payload, moov.end);
    const mvhd = inner.find((b) => b.type === 'mvhd');
    if (!mvhd) {
        return undefined;
    }
    const v1 = view.getUint8(mvhd.payload) === 1;
    const timescale = view.getUint32(mvhd.payload + (v1 ? 20 : 12));
    const duration = v1 ? Number(view.getBigUint64(mvhd.payload + 24)) : view.getUint32(mvhd.payload + 16);
    if (!timescale) {
        return undefined;
    }
    for (const trak of inner.filter((b) => b.type === 'trak')) {
        const tkhd = boxes(view, trak.payload, trak.end).find((b) => b.type === 'tkhd');
        if (!tkhd) {
            continue;
        }
        const offset = tkhd.payload + (view.getUint8(tkhd.payload) === 1 ? 88 : 76);
        const width = Math.round(view.getUint32(offset) / 65_536);
        const height = Math.round(view.getUint32(offset + 4) / 65_536);
        if (width > 0 && height > 0) {
            return { width, height, durationMs: Math.round((duration * 1000) / timescale) };
        }
    }
    return undefined;
};
