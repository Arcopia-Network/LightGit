/**
 * Git pkt-line helpers (https://git-scm.com/docs/protocol-common).
 */

export function pktLine(data: string | Buffer): Buffer {
  const payload = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  const len = payload.length + 4;
  if (len > 65520) throw new Error('pkt-line payload too large');
  return Buffer.concat([Buffer.from(len.toString(16).padStart(4, '0'), 'ascii'), payload]);
}

export const FLUSH_PKT = Buffer.from('0000', 'ascii');

/** Smart HTTP service advertisement header: "# service=git-upload-pack\n" + flush */
export function serviceAdvertisement(service: string): Buffer {
  return Buffer.concat([pktLine(`# service=${service}\n`), FLUSH_PKT]);
}

/** Side-band channel 3 (error) message, shown by the git client as "remote: ..." */
export function sidebandError(message: string): Buffer {
  return pktLine(Buffer.concat([Buffer.from([3]), Buffer.from(`${message}\n`, 'utf8')]));
}

/** "ERR <message>" packet, understood by clients during ref advertisement */
export function errPacket(message: string): Buffer {
  return pktLine(`ERR ${message}\n`);
}

export interface ReceiveCommand {
  oldSha: string;
  newSha: string;
  ref: string;
}

/**
 * Parse the command list at the start of a receive-pack request body
 * (`<old> <new> <ref>\0<capabilities>` lines followed by a flush, then the pack).
 * Returns the commands and the byte offset where they end. Only used for
 * pre-flight checks; the authoritative check is the pre-receive hook.
 */
export function parseReceiveCommands(buf: Buffer): { commands: ReceiveCommand[]; capabilities: string[]; end: number } | null {
  const commands: ReceiveCommand[] = [];
  let capabilities: string[] = [];
  let pos = 0;
  while (pos + 4 <= buf.length) {
    const len = parseInt(buf.subarray(pos, pos + 4).toString('ascii'), 16);
    if (Number.isNaN(len)) return null;
    if (len === 0) return { commands, capabilities, end: pos + 4 };
    if (pos + len > buf.length) return null; // incomplete
    let line = buf.subarray(pos + 4, pos + len).toString('utf8');
    pos += len;
    const nul = line.indexOf('\0');
    if (nul >= 0) {
      capabilities = line.slice(nul + 1).trim().split(' ').filter(Boolean);
      line = line.slice(0, nul);
    }
    if (line.startsWith('shallow ')) continue;
    if (line.startsWith('push-cert')) return { commands, capabilities, end: pos };
    const [oldSha = '', newSha = '', ref = ''] = line.trim().split(' ');
    if (oldSha && newSha && ref) commands.push({ oldSha, newSha, ref });
  }
  return null;
}
