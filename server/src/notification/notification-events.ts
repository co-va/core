import type { MessagePurpose } from '../communication/message-purpose';

export type NotificationEventDefinition = {
  type: string;
  group: string;
  title: string;
  description: string;
  defaultTitle: string;
  defaultBody: string;
  variables: string[];
  purpose: MessagePurpose;
};

type NotificationEventDefinitionInput = Omit<NotificationEventDefinition, 'purpose'>;

function serviceEvent(definition: NotificationEventDefinitionInput): NotificationEventDefinition {
  return Object.freeze({ ...definition, purpose: 'SERVICE' as const });
}

export const NOTIFICATION_EVENT_CATALOG: readonly NotificationEventDefinition[] = Object.freeze([
  serviceEvent({
    type: 'booking.created',
    group: 'Запись',
    title: 'Запись создана',
    description: 'После создания записи',
    defaultTitle: 'Запись создана',
    defaultBody: 'Запись создана на {{date}} в {{time}}.',
    variables: ['date', 'time', 'workplace', 'person.name', 'person.surname'],
  }),
  serviceEvent({
    type: 'booking.preliminary-created', group: 'Запись', title: 'Предварительная запись',
    description: 'После предварительной записи без времени', defaultTitle: 'Предварительная запись принята',
    defaultBody: 'Вы предварительно записались на {{date}}. Когда рабочие даты откроются, мы пришлём приглашение выбрать дату и время.',
    variables: ['date','workplace','person.name','person.surname'],
  }),
  serviceEvent({
    type: 'booking.preliminary-received', group: 'Запись', title: 'Поступила предварительная запись',
    description: 'Профессионалу при получении предварительной записи', defaultTitle: 'Поступила предварительная запись',
    defaultBody: 'Поступила предварительная запись на {{date}}. {{workplace}}.',
    variables: ['date','workplace'],
  }),
  serviceEvent({
    type: 'booking.preliminary-dates-opened', group: 'Запись', title: 'Рабочие даты открыты',
    description: 'Когда опубликованы рабочие даты для предварительной записи', defaultTitle: 'Рабочие даты открыты',
    defaultBody: 'Вы предварительно записывались. Рабочие даты открыты — выберите удобную дату и время: {{link}}',
    variables: ['date','workplace','link','person.name','person.surname'],
  }),
  serviceEvent({
    type: 'booking.rescheduled',
    group: 'Запись',
    title: 'Запись перенесена',
    description: 'После изменения даты или времени',
    defaultTitle: 'Запись перенесена',
    defaultBody: 'Запись перенесена на {{date}} в {{time}}.',
    variables: ['date', 'time', 'workplace', 'person.name', 'person.surname'],
  }),
  serviceEvent({
    type: 'booking.cancelled',
    group: 'Запись',
    title: 'Запись отменена',
    description: 'После отмены записи',
    defaultTitle: 'Запись отменена',
    defaultBody: 'Запись на {{date}} в {{time}} отменена.',
    variables: ['date', 'time', 'workplace', 'person.name', 'person.surname'],
  }),
  serviceEvent({
    type: 'booking.deleted',
    group: 'Запись',
    title: 'Запись удалена',
    description: 'После полного удаления записи',
    defaultTitle: 'Запись удалена',
    defaultBody: 'Запись на {{date}} в {{time}} удалена.',
    variables: ['date', 'time', 'workplace', 'person.name', 'person.surname'],
  }),
  serviceEvent({
    type: 'booking.confirmed',
    group: 'Запись',
    title: 'Запись подтверждена',
    description: 'После подтверждения записи',
    defaultTitle: 'Запись подтверждена',
    defaultBody: 'Запись на {{date}} в {{time}} подтверждена.',
    variables: ['date', 'time', 'workplace', 'person.name', 'person.surname'],
  }),
  serviceEvent({
    type: 'booking.no-show',
    group: 'Запись',
    title: 'Неявка на запись',
    description: 'После отметки неявки',
    defaultTitle: 'Запись не состоялась',
    defaultBody: 'Запись {{date}} в {{time}} отмечена как не состоявшаяся.',
    variables: ['date', 'time', 'workplace', 'person.name', 'person.surname'],
  }),
  serviceEvent({
    type: 'booking.reminder',
    group: 'Запись',
    title: 'Напоминание о записи',
    description: 'Перед предстоящей записью',
    defaultTitle: 'Напоминание о записи',
    defaultBody: 'Напоминаем о записи {{date}} в {{time}}.',
    variables: ['date', 'time', 'workplace', 'person.name', 'person.surname'],
  }),
  serviceEvent({
    type: 'finance.payment',
    group: 'Финансы',
    title: 'Оплата проведена',
    description: 'После оплаты услуги или продажи',
    defaultTitle: 'Оплата проведена',
    defaultBody: 'Оплата на сумму {{amount}} проведена.',
    variables: ['amount', 'date', 'person.name', 'person.surname'],
  }),
  serviceEvent({
    type: 'finance.refund',
    group: 'Финансы',
    title: 'Возврат проведён',
    description: 'После возврата оплаты',
    defaultTitle: 'Возврат проведён',
    defaultBody: 'Возврат на сумму {{amount}} проведён.',
    variables: ['amount', 'date', 'person.name', 'person.surname'],
  }),
  serviceEvent({
    type: 'loyalty.changed',
    group: 'Лояльность',
    title: 'Программа лояльности изменена',
    description: 'После назначения или изменения программы лояльности',
    defaultTitle: 'Программа лояльности',
    defaultBody: 'Для вас изменена программа лояльности {{program}}.',
    variables: ['program', 'date', 'person.name', 'person.surname'],
  }),
  serviceEvent({
    type: 'personal-account.changed',
    group: 'Личный счёт',
    title: 'Личный счёт или задолженность изменены',
    description: 'После изменения личного счёта или задолженности',
    defaultTitle: 'Личный счёт',
    defaultBody: 'По вашему личному счёту произошло изменение.',
    variables: ['amount', 'date', 'person.name', 'person.surname'],
  }),
  serviceEvent({
    type: 'investment.participation',
    group: 'Инвестиции',
    title: 'Участие в инвестиции',
    description: 'После предложения участия или решения участника',
    defaultTitle: 'Участие в инвестиции',
    defaultBody: 'Изменился статус участия в инвестиции {{investment}}.',
    variables: ['investment', 'status', 'date', 'person.name', 'person.surname'],
  }),
  serviceEvent({
    type: 'consent.accepted',
    group: 'Документы и согласия',
    title: 'Согласие принято',
    description: 'После принятия согласия',
    defaultTitle: 'Согласие принято',
    defaultBody: 'Согласие «{{document}}» принято.',
    variables: ['document', 'date', 'person.name', 'person.surname'],
  }),
  serviceEvent({
    type: 'consent.revoked',
    group: 'Документы и согласия',
    title: 'Согласие отозвано',
    description: 'После отзыва согласия',
    defaultTitle: 'Согласие отозвано',
    defaultBody: 'Согласие «{{document}}» отозвано.',
    variables: ['document', 'date', 'person.name', 'person.surname'],
  }),
]);

export const NOTIFICATION_EVENT_TYPES = Object.freeze(NOTIFICATION_EVENT_CATALOG.map((event) => event.type));

// Optional capability-bound configurations must follow the same resolved
// tool rights as Professional. Base booking/payment/consent events remain
// available for existing service workflows; no fictional loan event is added.
const OPTIONAL_NOTIFICATION_CAPABILITIES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'loyalty.changed': ['loyalty.deposit.access', 'loyalty.certificate.access', 'loyalty.subscription.access', 'loyalty.referral.access', 'loyalty.bonus.access'],
  'personal-account.changed': ['loyalty.personal_account.access'],
  'investment.participation': ['finance.investment.self.access', 'finance.investment.raise.access', 'finance.investment.external.access'],
});

export function notificationCatalogForCapabilities(capabilities: readonly { key: string; enabled: boolean | null }[]) {
  const enabled = new Set(capabilities.filter(item => item.enabled === true).map(item => item.key));
  return NOTIFICATION_EVENT_CATALOG.filter(event => {
    const requiredAny = OPTIONAL_NOTIFICATION_CAPABILITIES[event.type];
    return !requiredAny || requiredAny.some(key => enabled.has(key));
  });
}

export function notificationEventDefinition(eventType: string) {
  return NOTIFICATION_EVENT_CATALOG.find((event) => event.type === eventType) || null;
}
