import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createMessage, generateKey, sign } from 'openpgp';

export interface Keys {
  armoredKey: string;
  fingerprint: string;
  privateKey: Awaited<ReturnType<typeof generateKey>>['privateKey'];
}

export async function makeKeys(): Promise<Keys> {
  const { privateKey, publicKey } = await generateKey({
    type: 'ecc',
    curve: 'ed25519Legacy',
    userIDs: [{ name: 'test dump key' }],
    format: 'object',
  });
  return { armoredKey: publicKey.armor(), fingerprint: publicKey.getFingerprint(), privateKey };
}

export async function detached(data: Buffer, signer: Keys): Promise<string> {
  return (await sign({
    message: await createMessage({ binary: data }),
    signingKeys: signer.privateKey,
    detached: true,
  })) as string;
}

export function sums(files: Record<string, Buffer>): string {
  return Object.entries(files)
    .map(([name, buf]) => `${createHash('sha256').update(buf).digest('hex')} *${name}`)
    .join('\n')
    .concat('\n');
}

export interface SignedDump {
  server: Server;
  base: string;
  requests: string[];
  /** Serves other bytes for an archive than the ones SHA256SUMS signs. */
  replace(name: string, bytes: Buffer): void;
}

/** Serves LATEST, a signed SHA256SUMS and the given archives over loopback HTTP. */
export async function serveSignedDump(
  dump: string,
  archives: Record<string, Buffer>,
  signer: Keys,
): Promise<SignedDump> {
  const signedSums = Buffer.from(sums(archives));
  const routes: Record<string, Buffer | string> = {
    '/LATEST': `${dump}\n`,
    [`/${dump}/SHA256SUMS`]: signedSums,
    [`/${dump}/SHA256SUMS.asc`]: await detached(signedSums, signer),
  };
  for (const [name, buf] of Object.entries(archives)) routes[`/${dump}/${name}`] = buf;
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.url ?? '');
    const route = routes[req.url ?? ''];
    if (route === undefined) {
      res.statusCode = 404;
      res.end();
    } else res.end(route);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    server,
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    replace: (name, bytes) => {
      routes[`/${dump}/${name}`] = bytes;
    },
  };
}
