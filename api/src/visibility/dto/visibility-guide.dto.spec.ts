/**
 * D5a — campaign "Can replace" (`replaceSlot`) DTO shape checks: a whole number >= 1, or null (= any photo), or absent.
 * The upper bound against the guide's own photo slot count is the service's job (plain-word 400).
 */
import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { CreateGuideCampaignDto, UpdateGuideCampaignDto } from './visibility-guide.dto';

const BASE = { name: 'Abhyanga', brandLabel: 'ADHO', startMonth: '2027-01', endMonth: '2027-02' };

const createErrs = (extra: object) =>
  validateSync(plainToInstance(CreateGuideCampaignDto, { ...BASE, ...extra })).map((e) => e.property);
const updateErrs = (extra: object) =>
  validateSync(plainToInstance(UpdateGuideCampaignDto, { expectedUpdatedAt: 'x', ...extra })).map((e) => e.property);

describe('Guide campaign DTOs — replaceSlot (D5a)', () => {
  it.each([[{}], [{ replaceSlot: 1 }], [{ replaceSlot: 2 }], [{ replaceSlot: null }]])('accepts %j', (extra) => {
    expect(createErrs(extra)).toEqual([]);
    expect(updateErrs(extra)).toEqual([]);
  });

  it.each([[0], [-1], [1.5], ['1'], ['any'], [true], [100]])('rejects replaceSlot %p', (v) => {
    expect(createErrs({ replaceSlot: v })).toEqual(['replaceSlot']);
    expect(updateErrs({ replaceSlot: v })).toEqual(['replaceSlot']);
  });
});
