import * as net from 'node:net';
import type { AddressInfo } from 'node:net';

/**
 * Yalnız testlerde: 127.0.0.1 üzerinde rastgele kapıda çalışan, yanıtları aşama aşama geciktirilebilen sahte SMTP
 * sunucusu. Gerçek nodemailer ile konuşur; ileti hiçbir yere iletilmez.
 */
export type SmtpStage = 'greeting' | 'ehlo' | 'auth' | 'mail' | 'rcpt' | 'data' | 'message';

export interface SmtpScript {
  /** Aşama yanıtından önceki gecikme (ms). `silent`: o aşamada hiç yanıt verilmez. `drop`: yanıt vermeden bağlantı koparılır. */
  delays?: Partial<Record<SmtpStage, number | 'silent' | 'drop'>>;
  /** Aşamanın olağan yanıtı yerine dönen satır (ör. `451 4.3.0 gecici`). */
  replies?: Partial<Record<SmtpStage, string>>;
}

export interface SmtpServerMessage {
  to: string[];
  raw: string;
}

export interface ScriptedSmtpServer {
  readonly port: number;
  /** İçeriği sunucuya bütünüyle ulaşan iletiler (yanıtlansın ya da yanıtlanmasın). */
  readonly received: SmtpServerMessage[];
  /** Sunucunun 250 ile kabul ettiği iletiler. */
  readonly accepted: SmtpServerMessage[];
  /** Kurulan bağlantı sayısı: her gönderim denemesi bir bağlantıdır. */
  connections(): number;
  script(next: SmtpScript): void;
  close(): Promise<void>;
}

const DEFAULT_REPLIES: Record<SmtpStage, string> = {
  greeting: '220 sentetik ESMTP',
  ehlo: '250-sentetik\r\n250-AUTH PLAIN LOGIN\r\n250 8BITMIME',
  auth: '235 2.7.0 ok',
  mail: '250 2.1.0 ok',
  rcpt: '250 2.1.5 ok',
  data: '354 devam',
  message: '250 2.0.0 kabul',
};

export async function startScriptedSmtpServer(initial: SmtpScript = {}): Promise<ScriptedSmtpServer> {
  let script = initial;
  let connectionCount = 0;
  const received: SmtpServerMessage[] = [];
  const accepted: SmtpServerMessage[] = [];
  const sockets = new Set<net.Socket>();
  const timers = new Set<NodeJS.Timeout>();

  const server = net.createServer((socket) => {
    connectionCount += 1;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    socket.setEncoding('utf8');

    let buffer = '';
    let inData = false;
    let loginStep = 0;
    let recipients: string[] = [];

    const reply = (stage: SmtpStage, line = script.replies?.[stage] ?? DEFAULT_REPLIES[stage], after?: () => void) => {
      const delay = script.delays?.[stage] ?? 0;
      if (delay === 'silent') return;
      if (delay === 'drop') return void socket.destroy();
      const write = () => {
        if (!socket.destroyed) socket.write(`${line}\r\n`);
        after?.();
      };
      if (!delay) return write();
      const timer = setTimeout(() => {
        timers.delete(timer);
        write();
      }, delay);
      timers.add(timer);
    };

    reply('greeting');
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      for (;;) {
        if (inData) {
          const end = buffer.indexOf('\r\n.\r\n');
          if (end < 0) return;
          const message = { to: recipients, raw: buffer.slice(0, end) };
          buffer = buffer.slice(end + 5);
          inData = false;
          recipients = [];
          received.push(message);
          const line = script.replies?.message ?? DEFAULT_REPLIES.message;
          reply('message', line, () => {
            if (line.startsWith('250')) accepted.push(message);
          });
          continue;
        }
        const eol = buffer.indexOf('\r\n');
        if (eol < 0) return;
        const line = buffer.slice(0, eol);
        buffer = buffer.slice(eol + 2);
        const command = line.toUpperCase();
        if (loginStep === 1) {
          loginStep = 2;
          socket.write('334 UGFzc3dvcmQ6\r\n');
        } else if (loginStep === 2) {
          loginStep = 0;
          reply('auth');
        } else if (command.startsWith('EHLO') || command.startsWith('HELO')) reply('ehlo');
        else if (command.startsWith('AUTH PLAIN')) reply('auth');
        else if (command.startsWith('AUTH LOGIN')) {
          loginStep = 1;
          socket.write('334 VXNlcm5hbWU6\r\n');
        } else if (command.startsWith('MAIL FROM:')) reply('mail');
        else if (command.startsWith('RCPT TO:')) {
          recipients.push(line.slice(8).trim().replace(/^<|>.*$/g, ''));
          reply('rcpt');
        } else if (command === 'DATA') {
          const dataReply = script.replies?.data ?? DEFAULT_REPLIES.data;
          reply('data', dataReply, () => {
            inData = dataReply.startsWith('354');
          });
        } else if (command === 'QUIT') socket.end('221 2.0.0 bye\r\n');
        else socket.write('500 5.5.1 taninmayan komut\r\n');
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    received,
    accepted,
    connections: () => connectionCount,
    script: (next) => {
      script = next;
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const timer of timers) clearTimeout(timer);
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

/** Dinleyeni olmayan kapı: gerçek bağlantı reddini (ECONNREFUSED) ölçmek için. */
export async function closedLocalPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/** İletinin çözülmüş gövde metni (düz metin + HTML bölümleri art arda); alıcının gördüğü içeriği ölçmek için. */
export function mailBody(raw: string): string {
  return raw
    .split(/\r\n--[^\r\n]+\r\n/)
    .map((part) => {
      const split = part.indexOf('\r\n\r\n');
      if (split < 0) return '';
      const encoding = /content-transfer-encoding:\s*(\S+)/i.exec(part.slice(0, split))?.[1]?.toLowerCase();
      const body = part.slice(split + 4);
      if (encoding === 'base64') return Buffer.from(body, 'base64').toString('utf8');
      if (encoding !== 'quoted-printable') return body;
      const bytes = body.replace(/=\r\n/g, '').replace(/=([0-9A-F]{2})/g, (_match, hex: string) => String.fromCharCode(parseInt(hex, 16)));
      return Buffer.from(bytes, 'latin1').toString('utf8');
    })
    .join('\n');
}
