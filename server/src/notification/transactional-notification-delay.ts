import { BadRequestException } from '@nestjs/common';

const MAX_DELAY_MINUTES = 525600;

export function transactionalDelayMinutes(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > MAX_DELAY_MINUTES) {
    throw new BadRequestException('Задержка должна быть целым числом минут от 0 до 525600.');
  }
  return value;
}
