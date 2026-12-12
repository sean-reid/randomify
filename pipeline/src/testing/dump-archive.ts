import { spawnSync } from 'node:child_process';
import { buffer } from 'node:stream/consumers';
import tar from 'tar-stream';

export interface Member {
  name: string;
  data?: string | Buffer;
  type?: 'file' | 'symlink' | 'link' | 'directory' | 'character-device';
  linkname?: string;
}

export async function tarBytes(members: Member[]): Promise<Buffer> {
  const pack = tar.pack();
  for (const m of members) {
    pack.entry(
      { name: m.name, type: m.type ?? 'file', ...(m.linkname ? { linkname: m.linkname } : {}) },
      m.data ?? '',
    );
  }
  pack.finalize();
  return buffer(pack);
}

export function bzip2(data: Buffer): Buffer {
  const out = spawnSync('bzip2', ['-c', '-9'], { input: data, maxBuffer: 1 << 30 });
  if (out.status !== 0) throw new Error('bzip2 failed');
  return out.stdout;
}
