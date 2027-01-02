import { Logger } from '@nestjs/common';
import type { StorageService } from '../../storage/storage.service';
import { SpinPanService } from './spin-pan.service';

const PAN = 'ABCDE1234F';
const WHERE = { clientId: 'a', campaignId: 'c1', winId: 'w1' };
const PHOTO = { bytes: Buffer.from('photo'), mime: 'image/jpeg', ext: 'jpg' };

describe('a stored file that could not be checked', () => {
  const files = new Set<string>();
  const storage = {
    uploadFile: jest.fn(async (_b: Buffer, key: string) => void files.add(key)),
    copyFile: jest.fn(async (_from: string, key: string) => void files.add(key)),
    statObject: jest.fn(async () => null as { size: number; contentType: string } | null),
    deleteFile: jest.fn(async (key: string) => void files.delete(key)),
  };
  const pan = new SpinPanService(storage as unknown as StorageService);
  let logged: string[];
  beforeEach(() => {
    files.clear();
    jest.clearAllMocks();
    logged = [];
    for (const level of ['warn', 'error'] as const) jest.spyOn(Logger.prototype, level).mockImplementation((m: unknown) => void logged.push(String(m)));
  });
  afterEach(() => jest.restoreAllMocks());
  const refused = { response: { details: { code: 'UPLOAD_FAILED' } } };

  it.each([['uploaded', PHOTO], ['copied', { kycSubmissionId: 'k', panNumber: PAN, fileKey: 'kyc/1.jpg', ext: 'jpg', size: 5 }]])('is removed when %s', async (_name, source) => {
    await expect(pan.store(WHERE, source)).rejects.toMatchObject(refused);
    expect(storage.deleteFile).toHaveBeenCalledTimes(1);
    expect([...files]).toEqual([]);
  });

  it('is named in the log, and nothing else, when it cannot be removed either', async () => {
    storage.deleteFile.mockRejectedValueOnce(new Error(`no access for asha@example.com ${PAN}`));
    await expect(pan.store(WHERE, PHOTO)).rejects.toMatchObject(refused);
    const [key] = files;
    const line = logged.find((l) => l.includes(key));
    expect(line).toBeDefined();
    expect(logged.join()).not.toMatch(/asha|ABCDE/);
  });

  it('stays when it is complete', async () => {
    storage.statObject.mockResolvedValueOnce({ size: 5, contentType: 'image/jpeg' });
    const key = await pan.store(WHERE, PHOTO);
    expect(files.has(key)).toBe(true);
    expect(storage.deleteFile).not.toHaveBeenCalled();
  });
});
