import { Buffer } from 'node:buffer';

export type DeliveryLogStatus = 'pending' | 'processing' | 'sent' | 'delivered' | 'read' | 'failed' | 'skipped' | 'unknown';

const KNOWN_STATUS = new Set<DeliveryLogStatus>(['pending', 'processing', 'sent', 'delivered', 'read', 'failed', 'skipped']);

export function deliveryStatus(raw: string): DeliveryLogStatus {
  const value = raw.trim().toLowerCase();
  if (value === 'created' || value === 'retry') return 'pending';
  return KNOWN_STATUS.has(value as DeliveryLogStatus) ? value as DeliveryLogStatus : 'unknown';
}

export function maskedDestination(channel: string, value: string) {
  const recipient = value.trim();
  if (!recipient) return '';
  if (channel === 'EMAIL') {
    const n = recipient.lastIndexOf('@');
    const domain = recipient.slice(n + 1);
    return n > 0 && /^[\p{L}\p{N}.-]+$/u.test(domain) ? recipient[0] + '•••@' + domain : 'Email клиента';
  }
  if (channel === 'PUSH') return 'Устройство клиента';
  if (channel === 'TELEGRAM') return 'Чат Telegram';
  if (channel === 'IN_APP') return 'Приложение User';
  if (channel === 'SMS' || channel === 'PHONE') {
    const number = recipient.replace(/\D/g, '');
    return number.length >= 4 ? '••• ' + number.slice(-4) : 'Телефон клиента';
  }
  return 'Адрес получателя';
}

export function deliveryReason(code: string | null, error: string | null, status: DeliveryLogStatus) {
  switch (code) {
    case 'ACCOUNT_REQUIRED': return 'У клиента нет связанного аккаунта User';
    case 'EVENT_DISABLED': return 'Этот тип уведомлений выключен в настройках Prof';
    case 'CONTACT_REQUIRED': return 'У клиента нет адреса или подключённого канала';
    case 'PUSH_SUBSCRIPTION_REQUIRED': return 'У клиента нет активной подписки на Push';
    case 'CHANNEL_NOT_ALLOWED': return 'Отправка по этому каналу не разрешена';
    case 'SOURCE_DELETED': return 'Исходная запись или операция удалена до отправки';
    case 'RECIPIENT_CHANGED': return 'Не удалось подтвердить связь с аккаунтом клиента';
    case 'RECIPIENT_OPTED_OUT': return 'Клиент отключил получение уведомлений';
    case 'OWNER_REQUIRED': return 'Владелец рабочей области не найден';
    case 'ATTEMPTS_EXHAUSTED': return 'Попытки отправки исчерпаны';
    case 'DELIVERY_UNAVAILABLE': return 'Канал отправки недоступен';
    case 'EMAIL_NOT_VERIFIED': return 'Email клиента не подтверждён';
    case 'DELIVERY_RESULT_UNCONFIRMED': return 'Нет подтверждения результата отправки';
  }
  if (status === 'failed' || status === 'skipped') {
    if (/запрещ|opt.out|not allowed|consent/i.test(error || '')) return 'Отправка по этому каналу не разрешена';
    if (/\b410\b|subscription.*(?:expired|gone)|bot was blocked/i.test(error || '')) return 'Подписка или подключение больше не действует';
    if (/timeout|timed out|etimedout/i.test(error || '')) return 'Канал не ответил вовремя';
    return status === 'failed' ? 'Канал вернул ошибку отправки' : 'Отправка не выполнена';
  }
  return '';
}

export function encodeDeliveryCursor(date: Date, id: string) {
  return Buffer.from(JSON.stringify([date.toISOString(), id])).toString('base64url');
}

export function decodeDeliveryCursor(value: string) {
  if (!value || value.length > 420 || !/^[a-zA-Z0-9_-]+$/.test(value)) return null;
  try {
    const pair = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string'
      || typeof pair[1] !== 'string' || !/^[a-zA-Z0-9:_-]{1,140}$/.test(pair[1])) return null;
    const date = new Date(pair[0]);
    if (date.toISOString() !== pair[0]) return null;
    return { date, id: pair[1] };
  } catch {
    return null;
  }
}
