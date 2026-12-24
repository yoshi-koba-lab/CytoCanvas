/**
 * サーバから来る base64(zlib(uint16 LE)) の復号。
 *
 * 512² のグリッドで 144KB 前後・**イベント数に依存しない定数**。
 * 展開は標準の `DecompressionStream("deflate")` を使う。zlib ヘッダ付き
 * （Python の `zlib.compress`）なので "deflate"（"deflate-raw" ではない）。
 * ライブラリ（pako 等）は入れない。
 */

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

let warnedNoDecompression = false;

export async function inflateBase64(b64: string): Promise<Uint8Array> {
  const bytes = base64ToBytes(b64);
  const DS = (globalThis as { DecompressionStream?: typeof DecompressionStream })
    .DecompressionStream;
  if (!DS) {
    if (!warnedNoDecompression) {
      warnedNoDecompression = true;
      console.error(
        "DecompressionStream が使えないブラウザです（Chrome 80+/Safari 16.4+/Firefox 113+ が必要）。",
      );
    }
    throw new Error(
      "このブラウザは zlib 展開（DecompressionStream）に対応していません。",
    );
  }
  const stream = new Blob([bytes as unknown as BlobPart])
    .stream()
    .pipeThrough(new DS("deflate"));
  const buf = await new Response(stream).arrayBuffer();
  return new Uint8Array(buf);
}

/** uint16 LE の並び（バイト境界がずれても安全にコピーする）。 */
export function bytesToU16(bytes: Uint8Array): Uint16Array {
  const n = bytes.byteLength >> 1;
  const out = new Uint16Array(n);
  for (let i = 0; i < n; i++) out[i] = bytes[2 * i] | (bytes[2 * i + 1] << 8);
  return out;
}

/** uint32 LE の並び。 */
export function bytesToU32(bytes: Uint8Array): Uint32Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return Uint32Array.from({ length: bytes.byteLength >> 2 }, (_, i) => view.getUint32(4 * i, true));
}

/** base64(zlib(uint16 LE)) -> Uint16Array */
export const decodeU16 = async (b64: string): Promise<Uint16Array> => bytesToU16(await inflateBase64(b64));

/** 密度ランク（uint16 0..65535）-> Float32Array [0,1]。 */
export async function decodeRank(b64: string): Promise<Float32Array> {
  const u16 = await decodeU16(b64);
  const out = new Float32Array(u16.length);
  for (let i = 0; i < u16.length; i++) out[i] = u16[i] / 65535;
  return out;
}

/** 生カウントグリッド（uint16）。ドットプロット・輪郭線・ツールチップで使う。 */
export async function decodeCounts(b64: string): Promise<Uint16Array> {
  return decodeU16(b64);
}
