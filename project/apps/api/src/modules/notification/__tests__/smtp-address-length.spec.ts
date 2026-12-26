/** Çok uzun adres alanı nodemailer'ın adres çözümleyicisine VERİLMEZ (GHSA-v53p-9fqp-m79j: 99 KB girdi 10 sn). */
import * as fs from 'fs';
import * as path from 'path';
import { SmtpDelivery, withBoundedAddresses } from '../smtp-delivery';

describe('withBoundedAddresses', () => {
  const mail = { from: '"Büro" <buro@example.test>', to: 'a@example.test', subject: 's', html: 'x'.repeat(50_000) };

  it('olağan iletiyi değiştirmeden döndürür; gövde uzunluğu sayılmaz', () => {
    expect(withBoundedAddresses(mail)).toBe(mail);
  });

  it.each(['from', 'to', 'cc', 'bcc', 'replyTo'])('%s çok uzunsa kesin ret verir', (field) => {
    let error: unknown;
    try {
      withBoundedAddresses({ ...mail, [field]: 'a'.repeat(9_000) });
    } catch (e) {
      error = e;
    }
    expect(error).toMatchObject({ code: 'EENVELOPE' });
    expect(new SmtpDelivery().classify(error)).toBe('REJECTED');
  });

  it('dizi verilen alıcıların toplamı sınırlanır', () => {
    expect(() => withBoundedAddresses({ ...mail, to: Array(500).fill('uzunca-adres@example.test') })).toThrow();
  });

  it('SmtpDelivery ret verirken bekleyen zamanlayıcı bırakmaz', async () => {
    jest.useFakeTimers();
    try {
      const transporter = { use: jest.fn(), sendMail: jest.fn() };
      await expect(new SmtpDelivery().sendWithin(transporter as never, { ...mail, to: 'a'.repeat(9_000) })).rejects.toMatchObject({ code: 'EENVELOPE' });
      expect(transporter.sendMail).not.toHaveBeenCalled();
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('bütün gönderimler bu denetimden geçer', () => {
    const root = path.resolve(__dirname, '../../..');
    const direct = (fs.readdirSync(root, { recursive: true }) as string[])
      .filter((file) => file.endsWith('.ts') && !file.includes('__tests__'))
      .filter((file) => /\.sendMail\((?!withBoundedAddresses\(|bounded\))/.test(fs.readFileSync(path.join(root, file), 'utf8')));
    expect(direct).toEqual([]);
  });
});
