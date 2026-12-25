// Core resolves the authenticated contact identity; financial precedence is provided by Professional.
import { BadRequestException, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { personalReminderInstant, personalReminderPayload, savePersonalReminder } from '../notification/personal-reminder';
import { DepositService } from '../loyalty/deposit.service';
import { expireDepositInstances } from '../loyalty/deposit-state';
import { planProfessionalPriceCondition } from '../finance/professional-payment-plan';
import { PersonalAccountService } from '../loyalty/personal-account.service';
import { PrismaService } from '../prisma.service';
import { RecordService } from '../record/record.service';
import { ConsentPolicyService } from '../tenant-document-archive/consent-policy.service';

function text(value: unknown) {
  return String(value ?? '').trim();
}

function objectValue(value: unknown): Record<string, any> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {};
}

function arrayValue(value: unknown): any[] {
  return Array.isArray(value) ? value : [];
}

function canonicalPhone(value: unknown) {
  const digits = text(value).replace(/\D/g, '');
  if (digits.length === 10) return `7${digits}`;
  if (digits.length === 11 && digits.startsWith('8')) return `7${digits.slice(1)}`;
  return digits;
}

function profilePhones(profile: any) {
  return [...new Set([
    text(profile?.phone),
    ...arrayValue(profile?.phones).map((value) => text(value)),
  ].map(canonicalPhone).filter(Boolean))];
}


// One public projection of Professional's canonical nine-row/three-cell card.
// Preserve every approved position and style; strip unauthorized field keys
// BEFORE passing the card to User. Historic single-field rows are supported
// as input, but no second rendering template is created here.
function publicCardAppearance(value: unknown, allowed: Set<string>) {
  const saved = objectValue(value);
  const visible = new Set<string>();
  const publicField = (value: unknown) => {
    const key = text(value);
    if (!allowed.has(key)) return '';
    visible.add(key);
    return key;
  };
  const appearance = {
    ...saved,
    ...(Array.isArray(saved.lines) ? {
      lines: saved.lines.map((item: unknown) => {
        const line = objectValue(item);
        const cells = objectValue(line.cells);
        return {
          ...line,
          ...(line.cells && typeof line.cells === 'object' ? {
            cells: Object.fromEntries(['left', 'center', 'right'].map((column) => {
              const cell = objectValue(cells[column]);
              return [column, { ...cell, field: publicField(cell.field) }];
            })),
          } : {}),
          field: publicField(line.field),
        };
      }),
    } : {}),
  };
  return { appearance, visible };
}

function publicContactCard(appearanceValue: unknown, fieldValues: Array<{ value: string; label: string; text: string }>, photo: unknown, position: string) {
  const { appearance, visible } = publicCardAppearance(
    appearanceValue, new Set(fieldValues.map((field) => field.value)),
  );
  return { appearance, fields: fieldValues.filter((field) => visible.has(field.value)), photo: text(photo), photoPosition: position };
}

function publicDiscountText(value: unknown) {
  const percent = Number(objectValue(value).percent);
  return Number.isFinite(percent) && percent > 0 ? String(percent) + '%' : '';
}

function publicContactField(value: string, label: string, content: unknown) {
  return { value, label, text: text(content) };
}

function publicWorkTime(workplace: any) {
  const from = text(workplace?.from), to = text(workplace?.to);
  return from || to ? (from || '—') + ' - ' + (to || '—') : '';
}

function publicProfileFields(profile: any, workplaces: any[] = [], discount: unknown = null) {
  const first = workplaces[0] || {};
  const name = [text(profile?.name), text(profile?.surname)].filter(Boolean).join(' ');
  return [
    publicContactField('workTime', 'График', publicWorkTime(first)),
    publicContactField('workplaceName', 'Рабочее пространство', first.name),
    publicContactField('name', 'Имя и фамилия', name),
    publicContactField('firstName', 'Имя', profile?.name),
    publicContactField('surname', 'Фамилия', profile?.surname),
    publicContactField('profession', 'Профессия', profile?.profession),
    publicContactField('discount', 'Скидка', publicDiscountText(discount)),
    publicContactField('phone', 'Телефон', arrayValue(profile?.phones)[0] || profile?.phone),
    publicContactField('email', 'Email', arrayValue(profile?.emails)[0]),
    publicContactField('telegram', 'Telegram', arrayValue(profile?.telegrams)[0]),
    publicContactField('experience', 'Опыт', profile?.experience),
    publicContactField('about', 'О себе', profile?.about),
    publicContactField('professionAbout', 'О профессии', profile?.professionAbout),
    publicContactField('workplaceCount', 'Количество пространств', workplaces.length ? String(workplaces.length) : ''),
  ];
}

function publicWorkplaceFields(workplace: any, profile: any, discount: unknown = null) {
  const name = [text(profile?.name), text(profile?.surname)].filter(Boolean).join(' ');
  return [
    publicContactField('workTime', 'График', publicWorkTime(workplace)),
    publicContactField('workplaceName', 'Рабочее пространство', workplace?.name),
    publicContactField('city', 'Город', workplace?.city),
    publicContactField('address', 'Адрес', workplace?.address),
    publicContactField('workplacePhone', 'Телефон пространства', workplace?.phone),
    publicContactField('currency', 'Валюта', workplace?.currency),
    publicContactField('workplaceAbout', 'О рабочем пространстве', workplace?.about),
    publicContactField('discount', 'Скидка', publicDiscountText(discount)),
    publicContactField('profileName', 'Имя и фамилия', name),
    publicContactField('profileFirstName', 'Имя', profile?.name),
    publicContactField('profileSurname', 'Фамилия', profile?.surname),
    publicContactField('profession', 'Профессия', profile?.profession),
    publicContactField('profilePhone', 'Телефон профиля', arrayValue(profile?.phones)[0] || profile?.phone),
    publicContactField('profileEmail', 'Email', arrayValue(profile?.emails)[0]),
    publicContactField('profileTelegram', 'Telegram', arrayValue(profile?.telegrams)[0]),
    publicContactField('profileExperience', 'Опыт', profile?.experience),
    publicContactField('profileAbout', 'О себе', profile?.about),
    publicContactField('profileProfessionAbout', 'О профессии', profile?.professionAbout),
  ];
}

function profileCard(profile: any, workplaces: any[] = [], discount: unknown = null) {
  const position = String(Number(profile?.photoCropX ?? 50)) + '% ' + String(Number(profile?.photoCropY ?? 50)) + '%';
  return {
    tenantId: text(profile?.tenantId),
    profile: {
      name: text(profile?.name),
      surname: text(profile?.surname),
      phone: text(profile?.phone),
      photo: text(profile?.photo),
      photoCropX: Number(profile?.photoCropX ?? 50),
      photoCropY: Number(profile?.photoCropY ?? 50),
      profession: text(profile?.profession),
      about: text(profile?.about),
      cardAppearance: objectValue(profile?.cardAppearance),
      card: publicContactCard(profile?.cardAppearance, publicProfileFields(profile, workplaces, discount), profile?.photo, position),
    },
  };
}

function participantMatchesAccount(personValue: unknown, accountId: string, accountPhone: string) {
  const person = objectValue(personValue);
  const phone = canonicalPhone(accountPhone);
  return text(person.accountId) === accountId
    || Boolean(phone && canonicalPhone(person.phone) === phone)
    || arrayValue(person.phones).some((value) => canonicalPhone(value) === phone);
}

function recordMatchesAccount(dataValue: unknown, accountId: string, accountPhone: string) {
  const data = objectValue(dataValue);
  const participants = [
    objectValue(data.person),
    ...arrayValue(objectValue(data.group).participants).map((item) => objectValue(item)),
  ];
  return participants.some((person) => participantMatchesAccount(person, accountId, accountPhone));
}


function workplaceCard(workplace: any, profile: any = {}, discount: unknown = null) {
  const position = String(Number(workplace?.photoCropX ?? 50)) + '% ' + String(Number(workplace?.photoCropY ?? 50)) + '%';
  return {
    key: text(workplace?.key),
    name: text(workplace?.name),
    photo: text(workplace?.photo),
    photoCropX: Number(workplace?.photoCropX ?? 50),
    photoCropY: Number(workplace?.photoCropY ?? 50),
    city: text(workplace?.city),
    address: text(workplace?.address),
    phone: text(workplace?.phone),
    links: arrayValue(workplace?.links),
    about: text(workplace?.about),
    cardAppearance: objectValue(workplace?.cardAppearance),
    card: publicContactCard(workplace?.cardAppearance, publicWorkplaceFields(workplace, profile, discount), workplace?.photo, position),
  };
}

// A card is a projection of a SAVED Professional appearance, never a new
// User template. Only the explicit public fields for this program type carry
// values. Keep the configured cell positions and styles; never expose private Person data.
function publicProgramCard(
  templates: unknown, scope: string,
  values: { uei?: unknown; title?: unknown; subtitle?: unknown; status?: unknown; metaLeft?: unknown; metaRight?: unknown; personName?: unknown; benefit?: unknown; nominal?: unknown; funded?: unknown; spent?: unknown; balance?: unknown; toFund?: unknown; amountLabel?: unknown; currentAmount?: unknown; debt?: unknown },
  programCover?: unknown,
) {
  const template = arrayValue(templates)
    .map(objectValue).find((item) => text(item.scope) === scope) || {};
  const program = scope === 'loyalty-deposit' ? objectValue(programCover) : {};
  const custom = objectValue(program.cardAppearance);
  // The Professional editor saves a layout structure even when all cells are
  // intentionally empty. Only absence can select the saved program-type template.
  const usesCustom = Array.isArray(custom.lines)
    || (custom.gradient != null && typeof custom.gradient === 'object' && !Array.isArray(custom.gradient));
  const ownsPhoto = usesCustom || program.photo != null;
  const common = ['uei', 'title', 'subtitle', 'status', 'metaLeft', 'metaRight'];
  const specific = scope === 'loyalty-deposit' ? ['benefit', 'nominal', 'funded', 'spent', 'balance', 'toFund', 'personName']
    : scope === 'loyalty-personal-account' ? ['amountLabel', 'currentAmount', 'balance', 'debt'] : [];
  const { appearance, visible } = publicCardAppearance(
    usesCustom ? custom : template.appearance, new Set([...common, ...specific]),
  );
  const fields = [
    { value: 'uei', label: 'UEI', text: text(values.uei) },
    { value: 'title', label: 'Название', text: text(values.title) },
    { value: 'subtitle', label: 'Подпись', text: text(values.subtitle) },
    { value: 'status', label: 'Статус', text: text(values.status) },
    { value: 'metaLeft', label: 'Данные слева', text: text(values.metaLeft) },
    { value: 'metaRight', label: 'Данные справа', text: text(usesCustom ? values.nominal : values.metaRight) },
    { value: 'personName', label: 'Имя клиента', text: text(values.personName) },
    { value: 'benefit', label: 'Условие выгоды', text: text(values.benefit) },
    { value: 'nominal', label: 'Номинал программы', text: text(values.nominal) },
    { value: 'funded', label: 'Внесено клиентом', text: text(values.funded) },
    { value: 'spent', label: 'Списано за услуги', text: text(values.spent) },
    { value: 'balance', label: 'Остаток', text: text(values.balance) },
    { value: 'toFund', label: 'Осталось внести', text: text(values.toFund) },
    { value: 'amountLabel', label: 'Какой показатель на карте', text: text(values.amountLabel) },
    { value: 'currentAmount', label: 'Остаток или долг (автоматически)', text: text(values.currentAmount) },
    { value: 'debt', label: 'Задолженность', text: text(values.debt) },
  ].filter((item) => visible.has(item.value));
  return {
    appearance,
    fields,
    photo: text(ownsPhoto ? program.photo : template.photo),
    photoPosition: text(ownsPhoto ? program.photoPosition : template.photoPosition) || '50% 50%',
  };
}

// The same three existing code parts shown on the issued card in Professional.
function publicAssignedDepositCode(relations: Record<string, any>, person: Record<string, any>, deposit: Record<string, any>) {
  const programCode = text(relations[`loyalty-deposit-program:${text(deposit.programId)}`]);
  const personCode = text(relations[`person:${text(person.key || person.id)}`]) || text(person.uei);
  const number = Number(deposit.cardSequence);
  // A legacy or not-yet-issued card may have only the existing program code.
  // Match the existing display padding in Professional for an issued deposit.
  // Without an issuance sequence, display only the program's real code.
  if (!programCode || !Number.isSafeInteger(number) || number <= 0) return programCode;
  const sequence = String(number).padStart(4, '0').slice(-4);
  return `${programCode} ${personCode || '0000'} ${sequence}`;
}

// This is formatting only; the nominal and balances are taken from their
// existing sources. No new pricing/discount calculation takes place here.
function cardMoney(value: unknown) {
  return `${new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 })
    .format(Number(value || 0)).replaceAll(String.fromCharCode(160), ' ')} ₽`;
}

function depositCardStatus(value: unknown) {
  const status = text(value);
  return status === 'expired' ? 'Списан'
    : status === 'closed' || status === 'ended' ? 'Завершена'
    : status === 'paused' ? 'Приостановлена' : 'Активна';
}

// Project already-owned ledger facts; same field meanings as Professional.
function publicDepositCardValues(deposit: Record<string, any>, program: Record<string, any>) {
  const terms = objectValue(deposit.terms);
  const nominal = Number(terms.amount);
  const funded = Math.max(0, Number(deposit.fundedAmount) || 0);
  const hasNominal = terms.amount != null && Number.isFinite(nominal) && nominal > 0;
  const fixed = hasNominal && text(terms.amountMode || 'fixed') === 'fixed';
  const due = hasNominal ? Math.max(0, nominal - funded) : null;
  const spent = Array.isArray(deposit.history) ? Math.max(0, deposit.history.reduce((sum: number, entry: any) => {
    const amount = Number(entry?.amount);
    if (!['payment', 'deposit-import-spend'].includes(entry?.kind) || !Number.isFinite(amount) || amount <= 0) return sum;
    const direction = text(entry?.direction).toUpperCase();
    return direction === 'OUT' ? sum + amount : direction === 'IN' ? sum - amount : sum;
  }, 0)) : null;
  const benefit = terms.benefit || program.benefit || 'Без дополнительной выгоды';
  const nominalText = hasNominal ? cardMoney(nominal) : '';
  const status = deposit.status === 'active' && fixed
    ? (Math.max(0, Math.round((nominal - funded) * 100) / 100) <= .009 ? 'Оплачено' : 'К оплате ' + cardMoney(Math.max(0, Math.round((nominal - funded) * 100) / 100)))
    : depositCardStatus(deposit.status);
  return {
    title: deposit.programName || program.name || 'Депозит',
    subtitle: terms.termRule || program.termRule || 'Бессрочно',
    status, benefit, nominal: nominalText,
    funded: cardMoney(funded), spent: spent == null ? '' : cardMoney(spent),
    balance: deposit.balance == null ? '' : cardMoney(deposit.balance),
    toFund: due == null ? '' : cardMoney(due),
    // Existing saved layouts retain their original Core contract: benefit
    // and the amount actually funded by this person, never catalog nominal.
    // New layouts can explicitly select nominal, funded and other fields.
    metaLeft: benefit, metaRight: cardMoney(funded),
  };
}

// A discount may be shown only for the authenticated Account's own Person
// within a connected tenant. An explicit link to another account is never
// overridden by a coincidentally matching telephone number.
function personBelongsToAccount(personValue: unknown, accountId: string, accountPhone: string) {
  const person = objectValue(personValue);
  const linkedAccounts = [...arrayValue(person.accounts).map(text), text(person.accountId)].filter(Boolean);
  if (linkedAccounts.length) return linkedAccounts.includes(accountId);
  const phone = canonicalPhone(accountPhone);
  return Boolean(phone && [person.phone, ...arrayValue(person.phones)].map(canonicalPhone).includes(phone));
}

// An authorized contact identity is resolved in Core; price precedence is not.
async function effectiveDiscountForPerson(personValue: unknown, depositRows: any[], at: Date) {
  const person = objectValue(personValue);
  const personKey = text(person.key || person.id);
  if (!personKey) return null;
  const condition = await planProfessionalPriceCondition('account', at,
    depositRows.filter(row => text(row.personKey) === personKey), [], person);
  if (condition.conflict || !condition.source || condition.percent <= 0) return null;
  const source = condition.source;
  return { percent: condition.percent, source: source.type,
    programName: source.type === 'program' ? text(source.name) : '' };
}

function completedRecord(record: Record<string, any>) {
  if (text(record.status) === 'cancelled') return false;
  if (text(record.attendance) === 'arrived') return true;
  const date = text(record.date).slice(0, 10);
  const today = new Date().toISOString().slice(0, 10);
  return Boolean(date && date < today);
}

function recordSummary(record: Record<string, any>) {
  return {
    id: text(record.id),
    date: text(record.date).slice(0, 10),
    from: text(record.from),
    to: text(record.to),
    workplaceId: text(record.workplaceId),
    status: text(record.status),
    attendance: text(record.attendance),
    procedures: arrayValue(record.procedures).map((item) => {
      const procedure = objectValue(item);
      return {
        id: text(procedure.id),
        name: text(procedure.name),
        cost: Number(procedure.cost ?? procedure.price ?? 0),
        duration: Number(procedure.duration ?? 0),
      };
    }),
    finance: objectValue(record.finance),
    payment: objectValue(record.payment),
  };
}

@Injectable()
export class AccountContactsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly consentPolicy: ConsentPolicyService,
    private readonly personalAccounts: PersonalAccountService,
    private readonly deposits: DepositService,
    private readonly records: RecordService,
  ) {}

  private async account(accountId: string) {
    const account = await this.prisma.account.findUnique({
      where: { id: accountId },
      select: { id: true, phone: true, contacts: { select: { type: true, value: true } } },
    });
    if (!account) throw new UnauthorizedException('Аккаунт не найден');
    return account;
  }

  private async matchingRecords(accountId: string, accountPhone: string, tenantId = '') {
    const normalizedPhone = canonicalPhone(accountPhone);
    const phoneCandidates = [...new Set([
      text(accountPhone),
      normalizedPhone,
      normalizedPhone ? `+${normalizedPhone}` : '',
    ].filter(Boolean))];
    const where: any = {
      ...(tenantId ? { tenantId } : {}),
      OR: [
        { data: { path: ['person', 'accountId'], equals: accountId } },
        ...phoneCandidates.map((value) => ({ data: { path: ['person', 'phone'], equals: value } })),
      ],
    };
    const rows = await this.prisma.record.findMany({
      where,
      select: { tenantId: true, recordId: true, data: true, createdAt: true, updatedAt: true },
      orderBy: { createdAt: 'desc' },
    });
    return rows.filter((row) => recordMatchesAccount(row.data, accountId, accountPhone));
  }

  private matchingParticipants(records: Array<{ data: unknown }>, accountId: string, accountPhone: string) {
    const result: Record<string, any>[] = [];
    const seen = new Set<string>();
    for (const row of records) {
      const data = objectValue(row.data);
      const participants = [
        objectValue(data.person),
        ...arrayValue(objectValue(data.group).participants).map((item) => objectValue(item)),
      ];
      for (const participant of participants) {
        if (!participantMatchesAccount(participant, accountId, accountPhone)) continue;
        const key = text(participant.key || participant.id || participant.accountId || participant.phone);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        result.push(participant);
      }
    }
    return result;
  }

  private async professionalPerson(tenantId: string, accountId: string, accountPhone: string, records: Array<{ data: unknown }>) {
    const recordParticipants = this.matchingParticipants(records, accountId, accountPhone);
    const recordKeys = new Set(recordParticipants.flatMap((person) => [text(person.key), text(person.id)]).filter(Boolean));
    const phone = canonicalPhone(accountPhone);
    const rows = await this.prisma.person.findMany({
      where: { tenantId },
      orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
    });
    for (const row of rows) {
      const person = objectValue(row.data);
      const key = text(person.key || row.key);
      const accountIds = arrayValue(person.accounts).map((value) => text(value));
      const phones = [person.phone, ...arrayValue(person.phones)].map(canonicalPhone).filter(Boolean);
      if (recordKeys.has(key) || accountIds.includes(accountId) || Boolean(phone && phones.includes(phone))) {
        return { ...person, key };
      }
    }
    return recordParticipants[0] || null;
  }

  private async candidateTenantIds(accountId: string, accountPhone: string) {
    const [links, records] = await Promise.all([
      this.prisma.accountTenantLink.findMany({
        where: { accountId },
        select: { tenantId: true },
        orderBy: { updatedAt: 'desc' },
      }),
      this.matchingRecords(accountId, accountPhone),
    ]);
    return [...new Set([
      ...links.map((link) => text(link.tenantId)),
      ...records.map((record) => text(record.tenantId)),
    ].filter(Boolean))];
  }

  private async explicitlyRemoved(accountId: string, tenantId: string) {
    const link = await this.prisma.accountTenantLink.findUnique({
      where: { accountId_tenantId: { accountId, tenantId } },
      select: { id: true },
    });
    if (link) return false;
    try {
      const state = await this.consentPolicy.accountConsentState(tenantId, accountId);
      const pdn = arrayValue(state?.consents).find((item) => text(item?.documentId) === 'pdn-consent');
      return text(pdn?.status) === 'revoked' && text(pdn?.source) === 'account-contact-delete';
    } catch {
      return false;
    }
  }

  private async profileForTenant(tenantId: string) {
    const profile = await this.prisma.profile.findFirst({
      where: { tenantId },
      orderBy: { createdAt: 'asc' },
    });
    if (!profile) throw new NotFoundException('Профиль не найден');
    return profile;
  }

  private async contactContext(accountId: string, tenantIdValue: unknown) {
    const tenantId = text(tenantIdValue);
    if (!tenantId) throw new BadRequestException('Контакт не выбран');
    const account = await this.account(accountId);
    const [profile, link, records, removed] = await Promise.all([
      this.profileForTenant(tenantId),
      this.prisma.accountTenantLink.findUnique({
        where: { accountId_tenantId: { accountId: account.id, tenantId } },
      }),
      this.matchingRecords(account.id, account.phone, tenantId),
      this.explicitlyRemoved(account.id, tenantId),
    ]);
    if (removed || (!link && !records.length)) throw new NotFoundException('Контакт не найден');
    const person = await this.professionalPerson(tenantId, account.id, account.phone, records);
    return { tenantId, account, profile, link, records, person };
  }

  // The chat has the same contact authorization as the User contact card.
  // Read only: looking at a list must not bind an account or create a person.
  async messengerIdentity(accountId: string, tenantId: string) {
    const { account } = await this.contactContext(accountId, tenantId);
    return { accountId: account.id, phone: account.phone };
  }

  private async visibleDepositSummaries(tenantId: string, personKey: string) {
    if (!personKey) return [];
    const [rows, programRows] = await Promise.all([
      // DepositService owns the current/expired balance projection from the
      // FinanceOperation ledger, including amounts zeroed by older Core.
      this.deposits.list(tenantId, personKey),
      this.prisma.loyaltyDepositProgram.findMany({ where: { tenantId } }),
    ]);
    const programs = new Map(programRows.map((row) => [row.programId, objectValue(row.data)]));
    // Price percentage comes from the same active-program source as the Person discount.
    const activePrices = new Map(rows.filter((item) => item.status === 'active' && item.discountPercent > 0)
      .map((item) => [text(item.depositId), item.discountPercent]));
    return rows.map((row) => {
      const terms = objectValue(row.terms);
      const presentation = objectValue(terms.presentation);
      return {
        depositId: text(row.depositId),
        programId: text(row.programId),
        programName: text(row.programName),
        fundedAmount: Number(row.fundedAmount || 0),
        balance: Number(row.balance || 0),
        expiredUnusedAmount: Number(row.expiredUnusedAmount || 0),
        history: row.history,
        status: text(row.status),
        discountPercent: activePrices.get(text(row.depositId)) || 0,
        cardProgram: objectValue(programs.get(row.programId)),
        cardSequence: row.cardSequence,
        terms,
        visibleToPersonOverride: typeof presentation.visibleToPerson === 'boolean' ? presentation.visibleToPerson : null,
      };
    }).filter((deposit) => {
      if (typeof deposit.visibleToPersonOverride === 'boolean') return deposit.visibleToPersonOverride;
      return objectValue(programs.get(deposit.programId)).showToAll !== false;
    });
  }

  private async programSummaries(tenantId: string, personValue: unknown, savedAppearances?: unknown) {
    const person = objectValue(personValue);
    const personKey = text(person.key || person.id);
    if (!personKey) return [];
    const templates = savedAppearances ?? await this.prisma.businessAuxiliaryState.findUnique({
      where: { tenantId }, select: { data: true },
    }).then((row) => objectValue(row?.data).cardAppearanceTemplates);
    const [personalAccount, deposits, ueiState] = await Promise.all([
      this.personalAccounts.endUserSummary(tenantId, personKey).catch(() => null),
      this.visibleDepositSummaries(tenantId, personKey),
      this.prisma.ueiState.findUnique({
        where: { tenantId }, select: { data: true },
      }),
    ]);
    const relations = objectValue(objectValue(ueiState?.data).relations);
    const name = [text(person.name), text(person.surname)].filter(Boolean).join(' ') || 'Без имени';
    return [
      personalAccount ? {
        type: 'personal-account',
        title: 'Личный счёт',
        balance: Number(personalAccount.balance || 0),
        debtTotal: Number(personalAccount.debtTotal || 0),
        card: publicProgramCard(templates, 'loyalty-personal-account', {
          title: name,
          subtitle: 'Личный счёт',
          status: Number(personalAccount.debtTotal || 0) > .009 ? 'Есть задолженность'
            : Number(personalAccount.balance || 0) > .009 ? 'Есть остаток' : 'Нулевой остаток',
          metaLeft: Number(personalAccount.debtTotal || 0) > .009 ? 'Задолженность' : 'Денежный остаток',
          metaRight: cardMoney(Number(personalAccount.debtTotal || 0) > .009
            ? personalAccount.debtTotal : personalAccount.balance),
          amountLabel: Number(personalAccount.debtTotal || 0) > .009 ? 'Задолженность' : 'Денежный остаток',
          currentAmount: cardMoney(Number(personalAccount.debtTotal || 0) > .009
            ? personalAccount.debtTotal : personalAccount.balance),
          balance: cardMoney(personalAccount.balance),
          debt: cardMoney(personalAccount.debtTotal),
        }),
      } : null,
      ...deposits.map((deposit: Record<string, any>) => {
        const program = objectValue(deposit.cardProgram);
        const terms = objectValue(deposit.terms);
        return {
          type: 'deposit',
          depositId: text(deposit.depositId),
          title: text(deposit.programName) || 'Депозит',
          balance: Number(deposit.balance || 0),
          fundedAmount: Number(deposit.fundedAmount || 0),
          status: text(deposit.status),
          discountPercent: Number(deposit.discountPercent || 0),
          terms: {
            termRule: text(objectValue(deposit.terms).termRule),
            benefit: text(objectValue(deposit.terms).benefit),
          },
          card: publicProgramCard(templates, 'loyalty-deposit', {
            uei: publicAssignedDepositCode(relations, person, deposit),
            personName: [text(person.name), text(person.surname)].filter(Boolean).join(' '),
            ...publicDepositCardValues(deposit, program),
          }, program),
        };
      }),
    ].filter(Boolean);
  }

  // Both list and detail use one batched read of canonical Person and deposit
  // sources. This does not expose another contact's discount by phone collision.
  private async accountDiscounts(accountId: string, accountPhone: string, tenantIds: string[]) {
    const result = new Map<string, Awaited<ReturnType<typeof effectiveDiscountForPerson>>>();
    if (!tenantIds.length) return result;
    const [rows, deposits] = await Promise.all([
      this.prisma.person.findMany({
        where: { tenantId: { in: tenantIds } },
        select: { tenantId: true, key: true, data: true },
      }),
      this.prisma.loyaltyDepositInstance.findMany({
        where: { tenantId: { in: tenantIds } },
        select: {
          tenantId: true, personKey: true, status: true, fundedAt: true, terms: true,
          depositId: true, programId: true, programName: true,
        },
      }),
    ]);
    const candidates = new Map<string, Array<{ person: Record<string, any>; linked: boolean }>>();
    for (const row of rows) {
      const person: Record<string, any> = { ...objectValue(row.data), key: text(row.key) };
      if (!personBelongsToAccount(person, accountId, accountPhone)) continue;
      const linked = [...arrayValue(person.accounts).map(text), text(person.accountId)]
        .includes(accountId);
      const set = candidates.get(row.tenantId) || [];
      set.push({ person, linked });
      candidates.set(row.tenantId, set);
    }
    const byTenant = new Map<string, any[]>();
    for (const deposit of deposits) {
      const set = byTenant.get(deposit.tenantId) || [];
      set.push(deposit);
      byTenant.set(deposit.tenantId, set);
    }
    const now = new Date();
    await Promise.all(tenantIds.map(async tenantId => {
      const people = candidates.get(tenantId) || [];
      const linked = people.filter((item) => item.linked);
      const matches = linked.length ? linked : people;
      // An ambiguous identity must not leak a percentage from someone else.
      const person = matches.length === 1 ? matches[0].person : null;
      result.set(tenantId, await effectiveDiscountForPerson(
        person, byTenant.get(tenantId) || [], now,
      ));
    }));
    return result;
  }

  private async projectedRecords(context: Awaited<ReturnType<AccountContactsService['contactContext']>>) {
    const people = this.matchingParticipants(context.records, context.account.id, context.account.phone);
    if (context.person) people.push(objectValue(context.person));
    const unique = new Map<string, Record<string, any>>();
    for (const person of people) {
      const key = text(person.key || person.id || person.accountId || person.phone);
      if (key && !unique.has(key)) unique.set(key, person);
    }
    if (!unique.size) return [];
    return this.records.listForPeople(context.tenantId, [...unique.values()]);
  }

  async list(accountId: string) {
    const account = await this.account(accountId);
    const tenantIds = await this.candidateTenantIds(account.id, account.phone);
    if (!tenantIds.length) return [];

    const visible = [] as string[];
    for (const tenantId of tenantIds) {
      if (!(await this.explicitlyRemoved(account.id, tenantId))) visible.push(tenantId);
    }
    if (!visible.length) return [];

    const profiles = await this.prisma.profile.findMany({
      where: { tenantId: { in: visible } },
      orderBy: [{ tenantId: 'asc' }, { createdAt: 'asc' }],
    });
    const byTenant = new Map<string, any>();
    for (const profile of profiles) {
      if (!byTenant.has(profile.tenantId)) byTenant.set(profile.tenantId, profile);
    }
    const [discounts, workplaces] = await Promise.all([
      this.accountDiscounts(account.id, account.phone, visible),
      this.prisma.workplace.findMany({
        where: { tenantId: { in: visible }, deletedAt: null },
        orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
      }),
    ]);
    const byWorkplaceTenant = new Map<string, any[]>();
    for (const workplace of workplaces) {
      const items = byWorkplaceTenant.get(workplace.tenantId) || [];
      items.push(workplace);
      byWorkplaceTenant.set(workplace.tenantId, items);
    }
    return visible.map((tenantId) => {
      const profile = byTenant.get(tenantId);
      const discount = discounts.get(tenantId) || null;
      return profile ? {
        ...profileCard(profile, byWorkplaceTenant.get(tenantId) || [], discount),
        discount,
      } : null;
    }).filter(Boolean);
  }

  async searchByPhone(accountId: string, phoneValue: unknown) {
    const requestedPhone = canonicalPhone(phoneValue);
    if (requestedPhone.length < 10 || requestedPhone.length > 15) {
      throw new BadRequestException('Введите номер телефона полностью');
    }
    const account = await this.account(accountId);
    const contactTenantIds = new Set(await this.candidateTenantIds(account.id, account.phone));
    const profiles = await this.prisma.profile.findMany({
      orderBy: [{ tenantId: 'asc' }, { createdAt: 'asc' }],
    });
    const byTenant = new Map<string, any>();
    for (const profile of profiles) {
      if (!profilePhones(profile).includes(requestedPhone)) continue;
      if (!byTenant.has(profile.tenantId)) byTenant.set(profile.tenantId, profile);
    }

    const result = [] as any[];
    for (const profile of byTenant.values()) {
      const removed = await this.explicitlyRemoved(account.id, profile.tenantId);
      result.push({
        ...profileCard(profile),
        connected: contactTenantIds.has(profile.tenantId) && !removed,
      });
    }
    return result;
  }

  private async deletedInteractionWorkplaceKeys(context: Awaited<ReturnType<AccountContactsService['contactContext']>>) {
    const { tenantId, account, person } = context;
    const personKey = text(person?.key || person?.id);
    const phone = canonicalPhone(account.phone);
    const confirmedPhone = account.contacts.some((item) => item.type === 'PHONE' && canonicalPhone(item.value) === phone)
      ? phone : '';
    const rawPhone = confirmedPhone ? text(account.phone) : '';
    const domesticPhone = /^7\d{10}$/.test(confirmedPhone) ? `8${confirmedPhone.slice(1)}` : confirmedPhone;
    // Recover only the workspace key from the existing record history. This does
    // not restore a booking or return the deleted snapshot to User.
    const rows = await this.prisma.$queryRaw<Array<{ workplaceKey: string }>>`
      SELECT DISTINCT place."workplaceKey"
      FROM "BusinessHistoryEvent" h
      CROSS JOIN LATERAL (
        SELECT h."data"->'deleted' AS snapshot
      ) deleted
      CROSS JOIN LATERAL (
        SELECT COALESCE(NULLIF(deleted.snapshot->>'workplaceId', ''),
          NULLIF(deleted.snapshot->>'workplaceKey', ''), NULLIF(h."workplaceKey", '')) AS "workplaceKey"
      ) place
      WHERE h."tenantId" = ${tenantId}
        AND h."entityType" = 'record'
        AND h."eventType" = 'delete'
        AND place."workplaceKey" IS NOT NULL
        AND EXISTS (
          SELECT 1
          FROM jsonb_array_elements(
            jsonb_build_array(deleted.snapshot->'person') ||
            CASE WHEN jsonb_typeof(deleted.snapshot #> '{group,participants}') = 'array'
              THEN deleted.snapshot #> '{group,participants}' ELSE '[]'::jsonb END
          ) participant
          WHERE participant->>'accountId' = ${account.id}
            OR (
              COALESCE(participant->>'accountId', '') = ''
              AND (
                (${personKey} <> '' AND COALESCE(NULLIF(participant->>'key', ''), participant->>'id') = ${personKey})
                OR (${confirmedPhone} <> '' AND participant->>'phone' IN (
                  ${rawPhone}, ${confirmedPhone}, '+' || ${confirmedPhone},
                  ${domesticPhone}
                ))
              )
            )
        )
    `;
    return rows.map(({ workplaceKey }) => workplaceKey);
  }

  async detail(accountId: string, tenantIdValue: unknown) {
    const context = await this.contactContext(accountId, tenantIdValue);
    const workplaceKeys = [...new Set(context.records
      .map((row) => {
        const data = objectValue(row.data);
        return text(data.workplaceId || data.workplaceKey);
      })
      .filter(Boolean))];
    const savedViews = this.prisma.businessAuxiliaryState.findUnique({ where: { tenantId: context.tenantId }, select: { data: true } })
      .then((row) => arrayValue(objectValue(row?.data).cardAppearanceTemplates));
    const [allWorkplaces, programs, discounts, appearances, historicalWorkplaces] = await Promise.all([
      this.prisma.workplace.findMany({
        where: { tenantId: context.tenantId, deletedAt: null },
        orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
      }),
      savedViews.then((views) => this.programSummaries(context.tenantId, context.person, views)),
      this.accountDiscounts(context.account.id, context.account.phone, [context.tenantId]),
      savedViews,
      this.deletedInteractionWorkplaceKeys(context),
    ]);
    const discount = discounts.get(context.tenantId) || null;
    const connectedKeys = new Set([...workplaceKeys, ...historicalWorkplaces]);
    const sharedWorkplace = arrayValue(appearances).map(objectValue)
      .find((view) => text(view.scope) === 'workplace');
    const attachSavedWorkplaceView = (workplace: typeof allWorkplaces[number]) => {
      const own = objectValue(workplace.cardAppearance);
      const hasOwn = Array.isArray(own.lines)
        || (own.gradient != null && typeof own.gradient === 'object' && !Array.isArray(own.gradient));
      return hasOwn || !sharedWorkplace ? workplace
        : { ...workplace, cardAppearance: objectValue(sharedWorkplace.appearance) };
    };
    return {
      ...profileCard(context.profile, allWorkplaces, discount),
      connected: true,
      discount,
      workplaces: allWorkplaces
        .filter((workplace) => connectedKeys.has(text(workplace.key)))
        .map(attachSavedWorkplaceView)
        .map((workplace) => workplaceCard(workplace, context.profile, discount)),
      programs,
    };
  }

  async workplaceHistory(accountId: string, tenantIdValue: unknown, workplaceKeyValue: unknown) {
    const workplaceKey = text(workplaceKeyValue);
    if (!workplaceKey) throw new BadRequestException('Пространство не выбрано');
    const context = await this.contactContext(accountId, tenantIdValue);
    const allowed = context.records.some((row) => text(objectValue(row.data).workplaceId || objectValue(row.data).workplaceKey) === workplaceKey);
    if (!allowed) {
      const [historicalWorkplaces, workplace] = await Promise.all([
        this.deletedInteractionWorkplaceKeys(context),
        this.prisma.workplace.findFirst({
          where: { tenantId: context.tenantId, key: workplaceKey, deletedAt: null },
          select: { key: true },
        }),
      ]);
      if (!workplace || !historicalWorkplaces.includes(workplaceKey)) {
        throw new NotFoundException('Пространство не найдено в истории контакта');
      }
    }
    const rows = await this.projectedRecords(context);
    return arrayValue(rows)
      .filter((record) => text(record.workplaceId) === workplaceKey && completedRecord(objectValue(record)))
      .map((record) => recordSummary(objectValue(record)));
  }

  async recordDetail(accountId: string, tenantIdValue: unknown, recordIdValue: unknown) {
    const recordId = text(recordIdValue);
    if (!recordId) throw new BadRequestException('Запись не выбрана');
    const context = await this.contactContext(accountId, tenantIdValue);
    if (!context.records.some((row) => text(row.recordId || objectValue(row.data).id) === recordId)) {
      throw new NotFoundException('Запись не найдена');
    }
    const rows = await this.projectedRecords(context);
    const record = arrayValue(rows).find((item) => text(item?.id) === recordId);
    if (!record || !completedRecord(objectValue(record))) throw new NotFoundException('Запись не найдена');
    return record;
  }

  // Revalidates normal Account-to-record ownership on request and on due delivery.
  async personalRecordReminderTarget(accountId: string, tenantId: string, recordIdValue: unknown) {
    const recordId = text(recordIdValue);
    if (!recordId) throw new BadRequestException('Запись не выбрана');
    const context = await this.contactContext(accountId, tenantId);
    const row = context.records.find((item) => item.recordId === recordId);
    if (!row) throw new NotFoundException('Запись не найдена');
    const record = objectValue(row.data);
    const workplaceKey = text(record.workplaceId || record.workplaceKey);
    const [workplace, changes] = await Promise.all([
      workplaceKey ? this.prisma.workplace.findUnique({
        where: { tenantId_key: { tenantId: context.tenantId, key: workplaceKey } },
        select: { name: true, timeZone: true, deletedAt: true },
      }) : null,
      this.prisma.recordEvent.findMany({
        where: { tenantId: context.tenantId, recordId },
        select: { data: true },
      }),
    ]);
    const lifecycle = this.records.projectLifecycle(record, changes.map((item) => objectValue(item.data)));
    const status = text(record.status);
    const attendance = text(record.attendance || lifecycle.attendance);
    const date = text(record.date).slice(0, 10);
    const from = text(record.from).slice(0, 5);
    const timeZone = personalReminderPayload({ reminder: { timeZone: workplace?.timeZone } }, 'record').timeZone;
    const starts = personalReminderInstant(date, from, timeZone);
    const active = Boolean(workplace && !workplace.deletedAt && starts != null && lifecycle.status !== 'cancelled'
      && !record.deleted && !record.completed && !['cancelled', 'canceled', 'completed', 'deleted', 'no-show'].includes(status)
      && !['no-show', 'arrived'].includes(attendance));
    return { tenantId: context.tenantId, recordId, date, from, timeZone, starts, active, updatedAt: row.updatedAt,
      workplace: text(workplace?.name) };
  }

  async personalRecordReminder(accountId: string, tenantId: string, recordId: string) {
    const target = await this.personalRecordReminderTarget(accountId, tenantId, recordId);
    const rows = await this.prisma.$queryRaw<Array<{ enabled: boolean; offsetsMinutes: unknown; disabledOffsetsMinutes: unknown }>>`
      SELECT "enabled", "offsetsMinutes", "disabledOffsetsMinutes" FROM "AccountPersonalRecordReminder"
      WHERE "accountId" = ${accountId} AND "tenantId" = ${target.tenantId} AND "recordId" = ${target.recordId}
    `;
    return {
      reminder: personalReminderPayload({ reminder: { ...rows[0], timeZone: target.timeZone } }, 'record'),
      canEdit: target.active && target.starts != null && target.starts > Date.now(),
    };
  }

  async updatePersonalRecordReminder(accountId: string, tenantId: string, recordId: string, input: unknown) {
    const target = await this.personalRecordReminderTarget(accountId, tenantId, recordId);
    const source = objectValue(input);
    if (typeof source.enabled !== 'boolean') throw new BadRequestException('Не указано, включено ли напоминание');
    const canEdit = target.active && target.starts != null && target.starts > Date.now();
    if (source.enabled && !canEdit) throw new BadRequestException('Напоминание доступно только до начала визита');
    const reminder = savePersonalReminder({
      enabled: source.enabled, offsetsMinutes: source.offsetsMinutes, disabledOffsetsMinutes: source.disabledOffsetsMinutes,
      annual: false, timeZone: target.timeZone,
    }, {}, null, 'record', target.date, target.from).reminder;
    await this.prisma.$executeRaw`
      INSERT INTO "AccountPersonalRecordReminder" ("id", "accountId", "tenantId", "recordId", "enabled", "offsetsMinutes", "disabledOffsetsMinutes")
      VALUES (${randomUUID()}, ${accountId}, ${target.tenantId}, ${target.recordId}, ${reminder.enabled},
              ${JSON.stringify(reminder.offsetsMinutes)}::jsonb, ${JSON.stringify(reminder.disabledOffsetsMinutes || [])}::jsonb)
      ON CONFLICT ("accountId", "tenantId", "recordId") DO UPDATE SET
        "enabled" = EXCLUDED."enabled", "offsetsMinutes" = EXCLUDED."offsetsMinutes",
        "disabledOffsetsMinutes" = EXCLUDED."disabledOffsetsMinutes", "updatedAt" = CURRENT_TIMESTAMP
    `;
    return { reminder, canEdit };
  }

  async personalAccount(accountId: string, tenantIdValue: unknown) {
    const context = await this.contactContext(accountId, tenantIdValue);
    const personKey = text(objectValue(context.person).key || objectValue(context.person).id);
    if (!personKey) throw new NotFoundException('Личный счёт недоступен');
    const summary = await this.personalAccounts.endUserSummary(context.tenantId, personKey);
    if (!summary) throw new NotFoundException('Личный счёт недоступен');
    const detail = await this.personalAccounts.endUserView(context.tenantId, personKey);
    if (!detail) throw new NotFoundException('Личный счёт недоступен');
    return detail;
  }

  async depositDetail(accountId: string, tenantIdValue: unknown, depositIdValue: unknown) {
    const depositId = text(depositIdValue);
    if (!depositId) throw new BadRequestException('Депозит не выбран');
    const context = await this.contactContext(accountId, tenantIdValue);
    const personKey = text(objectValue(context.person).key || objectValue(context.person).id);
    if (!personKey) throw new NotFoundException('Депозит недоступен');
    const summaries = await this.visibleDepositSummaries(context.tenantId, personKey);
    if (!summaries.some((item) => text(item.depositId) === depositId)) throw new NotFoundException('Депозит недоступен');
    return this.deposits.get(context.tenantId, depositId);
  }

  async notificationChannels(accountId: string, tenantIdValue: unknown) {
    const { tenantId } = await this.contactContext(accountId, tenantIdValue);
    const rows = await this.prisma.contactNotificationOptOut.findMany({
      where: { accountId, tenantId },
      select: { channel: true },
    });
    const disabled = new Set(rows.map(({ channel }) => channel));
    return { push: !disabled.has('PUSH'), email: !disabled.has('EMAIL') };
  }

  async setNotificationChannel(accountId: string, tenantIdValue: unknown, channel: string, enabled: unknown) {
    if ((channel !== 'PUSH' && channel !== 'EMAIL') || typeof enabled !== 'boolean') {
      throw new BadRequestException('Укажите канал Push или Email и состояние уведомлений');
    }
    const { tenantId } = await this.contactContext(accountId, tenantIdValue);
    const scope = { tenantId, accountId, channel };
    if (enabled) {
      await this.prisma.contactNotificationOptOut.deleteMany({ where: scope });
    } else {
      await this.prisma.contactNotificationOptOut.createMany({ data: [scope], skipDuplicates: true });
    }
    return { enabled };
  }

  async consentState(accountId: string, tenantIdValue: unknown) {
    const tenantId = text(tenantIdValue);
    if (!tenantId) throw new BadRequestException('Контакт не выбран');
    await this.account(accountId);
    await this.profileForTenant(tenantId);
    return this.consentPolicy.accountConsentState(tenantId, accountId);
  }

  async acceptConsents(accountId: string, tenantIdValue: unknown, facts: unknown) {
    const tenantId = text(tenantIdValue);
    if (!tenantId) throw new BadRequestException('Контакт не выбран');
    await this.account(accountId);
    await this.profileForTenant(tenantId);
    await this.consentPolicy.acceptAccountConsents(tenantId, accountId, facts, 'account-contact');
    await this.prisma.accountTenantLink.upsert({
      where: { accountId_tenantId: { accountId, tenantId } },
      create: { accountId, tenantId },
      update: { updatedAt: new Date() },
    });
    return this.consentPolicy.accountConsentState(tenantId, accountId);
  }

  async revokeConsent(accountId: string, tenantIdValue: unknown, documentIdValue: unknown) {
    const tenantId = text(tenantIdValue);
    const documentId = text(documentIdValue);
    if (!tenantId || !documentId) throw new BadRequestException('Не выбран контакт или документ');
    await this.account(accountId);
    await this.consentPolicy.revokeAccountConsent(tenantId, accountId, documentId, 'account-contact');
    return this.consentPolicy.accountConsentState(tenantId, accountId);
  }

  async remove(accountId: string, tenantIdValue: unknown) {
    const tenantId = text(tenantIdValue);
    if (!tenantId) throw new BadRequestException('Контакт не выбран');
    const account = await this.account(accountId);
    const state = await this.consentPolicy.accountConsentState(tenantId, account.id).catch(() => ({ consents: [] } as any));
    const pdn = arrayValue(state?.consents).find((item) => text(item?.documentId) === 'pdn-consent');
    if (pdn?.documentId) {
      await this.consentPolicy.revokeAccountConsent(tenantId, account.id, 'pdn-consent', 'account-contact-delete').catch(() => null);
    }
    await this.consentPolicy.revokeAllForAccount(
      tenantId,
      account.id,
      account.contacts.map((contact) => ({ type: contact.type, value: contact.value })),
      'account-contact-delete',
    );
    await this.prisma.accountTenantLink.deleteMany({ where: { accountId: account.id, tenantId } });
    return { deleted: true };
  }
}
