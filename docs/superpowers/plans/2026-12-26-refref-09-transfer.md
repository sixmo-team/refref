# P09 — Перенос данных, денежных доказательств и доступа Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Проверить два независимых исходных состояния (B и F) и воспроизводимо перенести подтверждённый источник в чистую целевую БД с нулевой необъяснённой разницей по сущностям, заказам, ролям и кошелькам. Это не объединение двух копий одних данных.

**Architecture:** Согласованный read-only снимок F → валидируемый импорт в новую БД U + partner → независимая сверка обеих проекций. Нет подключения новой программы к БД F, применения baseline поверх прежней схемы, параллельной записи в две системы или replay исторических событий через worker. Путь миграции предназначен для данного F; уже существующий отдельный набор данных U нельзя считать пустой целью.

**Tech Stack:** PostgreSQL 16, pg_dump/pg_restore, postgres-js, Drizzle, TypeScript, Vitest, Better Auth и OpenBao.

**Spec:** [единый проект](../specs/2026-12-26-refref-union-design.md) · после [P08](2026-12-26-refref-08-bridge.md) по допуску R, P03–06 обязательны · [матрица](../reports/2026-12-26-refref-matrix.md) I01–12, E09–12, W01–08, O06–07, H01–04.

## Global Constraints

- **SKIPPED для локальной работы (P02.1 и внешние условия).** DBA, снимки БД и подписанная репетиция не нужны для разработки переноса. Источники миграций — закреплённые объекты Git, не соседняя копия. Переключение данных не выполнять. [Рабочая ветка и порядок проверок](../specs/2026-12-26-refref-union-design.md#локальная-разработка).

- Порядок [P01](2026-12-26-refref-01-lineage.md). P09 — создание утилиты и **репетиции на копиях**. Финальный freeze и переключение только P10 с отдельным разрешением. Неизвестно, существует ли рабочая БД и сколько в ней строк. Не считать пустоту по отсутствию доступа. Подтверждённое отсутствие рабочей истории не отменяет проверку непустого fixture.
- `D=packages/coredb`, `R=packages/referral`, `X=R/scripts/transfer`, `S=R/src/transfer`, `T=R/test`. Использовать `postgres` из D через его ограниченный экспорт для служебной операции либо явную ту же workspace-версию в R; не рассчитывать на hoist. SQL F закрепить по Git blobs входного SHA. Runner вне runtime images, с временными ролями и отдельной сетью, без интернет-доступа. Имена секретов/DSN через mounts или PG service, не argv, не выводить дампы и сырые ошибки.
- Режимы `inspect`, `import`, `verify` явно различны. `verify` не пишет. Ключ сопоставления `(snapshot,table,sourcePK)` в закрытом служебном журнале, deterministic target ID либо зафиксированная карта. Масштабировать курсором по PK и транзакцией на согласованный блок зависимостей; не держать весь dump в памяти. При неуспехе цель не публиковать. Не отключать триггеры и FK. Применённые миграции неизменяемы.

## Review Focus

1. F после push без подтверждённой линейки, неверная зона времени, пустой или непустой target (Task 1).
2. Сервисная запись, участник без external ID, конфликт роли и активное приглашение (Task 2).
3. Код с иным регистром, неполный referral, first claim и snapshot до архива (Task 3).
4. Денежная строка без правила, отрицательное начисление, processing/completed и потерянный ACK (Task 4).
5. Оборванный импорт, второй прогон и восстановление с независимой проверкой (Task 5).

---

## Карта данных 24 → U + partner

Источник: F `D/drizzle/meta/0007_snapshot.json` и SQL 0003–0007; цель: U `D/drizzle/0000_baseline.sql`, `0001_guards.sql` и P03–06. `p` означает `partner`. Решение `архив` — восстанавливаемое хранение с основанием, доступом и сроком, а не silent drop. Не архивировать несверенные денежные обязательства вместо их переноса.

| Источник F | Цель / правило преобразования | Сверка |
|---|---|---|
| `user` | `public.user` по id, ban/service в `p.account_state`, допуск автосоздания в `p.console_admission`; сервисные субъекты нужны для аудита, не живой login | Состав, verified/banned, срок, нет повышения роли |
| `account` | Связь provider/account/user. Хеш пароля только при доказанной совместимости BA; иначе принудительный защищённый reset. Не переносить действующие OAuth grants без одобрения | Реальный вход на синтетике, отказ service, новый OAuth consent |
| `session` | Отозвать, не переносить, явно завершить impersonation | 0 рабочих старых cookie, новый вход |
| `verification` | Токены погасить, необходимые письма запросить заново | Старые ссылки не работают, повторная верификация возможна |
| `org` | `workspace` по ID, имя, metadata, logo; не придумывать роль по slug | Число и уникальность допустимых slug |
| `org_user` | `workspace_member` с доказанной ролью | Пары и права в обе стороны |
| `invitation` | История + заново выпущенная адресная ссылка по решению администратора; не расширять product-only на workspace | Неактивные не восстанавливаются, старая ссылка не даёт прав |
| `product` | `project` Live с тем же ID, native Sandbox и policy; в текстовом `project.metadata` сериализованный JSON `{refref:{appType,useCase,paymentProvider,onboardingCompleted,onboardingStep}}` P07; старый slug отдельно | По одной паре, все URL/окружения, `useCase` исходная строка через запятые, не массив. Сохранить исходное metadata отдельно без потерь, owner не выводится из первого org |
| `product_secret` | Новый секрет и client ID для каждой среды, карта потребителей и перевыпуск widget JWT | Старый secret отвергается, нет второго verifier |
| `product_user` | Сопоставить членство и фактические права с org_user, хранить исходное ограничение в аудите, не создавать лишние workspace grants | Необъяснённая разница доступа блокирует |
| `apikey` | Отзыв и новые BA credentials по минимальным грантам, не переносить hash/referenceId F как workspace | Каждый авторизованный потребитель и отказ по чужому scope |
| `participant` | `public.participant`, `p.identity/owner/first_claim`, защищённый текущий payout recipient; kind из доказанной системы, не из UUID/email | ID, у одного owner один participant на проект, нет чужого claim |
| `program` | `p.program` по ID, даты, исходный шаблон, режим, config, self-service, approval. Исторический идентификатор остаётся в ссылках | Активность и отказ при недействительном approval |
| `program_user` | Сохранить исходное назначение, сверить membership и эффективные права; не превращать в enrollment | Без нового владельца/согласия |
| `program_terms` | `p.terms` дословный body, все ставки, начало/конец, publisher, fingerprint, время | Хеш и порядок по версии, не новая публикация |
| `program_acceptance` | `p.acceptance` по точной редакции, user, participant и времени | Нет акцепта за несогласившихся |
| `reward_rule` | `p.rule` со статусом, приоритетом, type/config, ID; `percentage` не преобразовывать второй раз | Старое fixed и новый percent дают исходные разные результаты |
| `refcode` | `p.code`, `p.code_key`, ID, активность и отношение владелец/программа/проект | Все коды, в т.ч. отключённые, коллизии отдельно |
| `reflink` | `p.link` + карта исторических productSlug/slug → codeId | 307 на верную цель либо исходный отказ |
| `referral` | `p.referral` с referrer, внешним покупателем, code, appliedCode, program; не `public.referral` | Несколько связей покупателя не схлопнуты |
| `event_definition` | `p.event_definition` сохранить id, type, name, description, config, включая custom | Импорт раньше P05; только на чистой установке без ввоза P05 создаёт signup/purchase при первом использовании, не seed demo |
| `event` | `p.event`, покупки → `p.purchase/resource_owner`, immutable snapshot, order key, источник, время, статусы | Не создавать pending U facts, не генерировать ACK по одному metadata |
| `reward` | `p.commission`, исходная decimal точно в signed minor, currency, type, status, disbursedAt, связи и coupon metadata | По ID и группе, тождество получателей и ACK |
| `payout` | `p.payout/payout_action`, ID, снимок получателя, idempotency, audit, namespace, reference, состояния и акторы | Реестры и резервы, ноль новых переводов |

### Task 1: Установить пригодность источника и назначения

**Files:** Create `X/main.ts`, `S/preflight.ts`, `T/transfer-preflight.integration.test.ts`, `T/transfer-source.ts`; Modify `R/package.json`, `pnpm-lock.yaml` при необходимости. Read `F/infra/migrate.mjs`, `F/D/drizzle/meta/_journal.json`, `D/scripts/migrate.mjs`.

**Interfaces:** Produces `inspect(source:Sql,target:Sql):Promise<Inventory>` с версиями, schema digest, counts, time basis, checkpoint и blockers без PII. `transfer` = `tsx scripts/transfer/main.ts` в R; корни источников допускаются только по утверждённому manifest.

- [ ] RED `noCrossRestore`: `expect(result.blockers).toContain('SOURCE_LINEAGE'); expect(await targetUserRows()).toBe(0)`. Проверить тот же DSN через alias, совпадение DB identity, непустой target, отсутствие journal и подложный mixed journal. Fixture `transfer-source.ts` строит F из восьми исходных SQL ровно в порядке journal после проверки SHA, в отдельной disposable БД.
- [ ] `pnpm -F @refref/referral test:db test/transfer-preflight.integration.test.ts` → отсутствует валидатор до реализации. Отдельно `pnpm -F @refref/referral transfer inspect` под контролем runner, до подключения отказ без проверенных входов.
- [ ] Для рабочей репетиции DBA создаёт согласованный backup через `pg_dump --format=custom --no-owner --no-acl --file="$BACKUP" --dbname=service=refref_source` и `pg_restore --exit-on-error --no-owner --no-acl --dbname=service=refref_rehearsal "$BACKUP"` в изолированную пустую копию без секретов сети/привилегий хоста; не восстанавливать поверх F или целевой U. Операционные роли/ACL, extensions, grants и настройки отдельно. Зашифрованное хранение, проверенные права, SHA и независимое восстановление. Дальнейшая обработка на копии с `REPEATABLE READ READ ONLY`. Для аналитики и CI — обезличенные данные с пересозданными согласованными ссылками, не изменять финансовый оригинал.
- [ ] Проверить идентичность кластера/DB и маркеров, schema/PK/index/FK/trigger и фактические hash всех journal entries, PG extension `btree_gist`, ограничения, счётчики и место. Неподтверждённый push или более ранняя F — отдельное восстановление доказанного источника на копии до новой сверки, не «проставить» журнал. Для timestamp без зоны подтвердить фактическую зону записи, DST и precision по независимым событиям, не предполагать UTC из текущего TimeZone. Повтор RED → только известная F и пустая цель после U+X допускаются; `inspect` не пишет.
- [ ] **Дополнительный RED `baseIsNotAnEmptyFork`** в `T/transfer-preflight.integration.test.ts`: два разных владельца при одном externalId, старый ключ с `user_id`, неизвестная валюта, существующее определение signup с чуждым seed ID, старая выплата, два `orderId` в одном scope. Проверить отдельно B с 0000…0002, B после `db:push` без журнала (`B docker-compose.yml:40–41`), промежуточный F, полный F и чистый T. `pnpm -F @refref/referral test:db test/transfer-preflight.integration.test.ts` до/после. Только документированные валидные состояния допускают дальнейшую работу.
- [ ] **Нормализация B → вход Task 2** в `S/preflight.ts`, `T/transfer-source.ts`: сверить все 21 таблицу B с SQL, каталогом и `meta/0002_snapshot.json`, доказать тождество 0000–0002 B/F по blob. Снять независимый отчёт по каждому PK, типизированному значению, ключу и отсутствующему полю. На **второй одноразовой восстановленной копии**, без приложения и отправителей, применить закреплённые SQL F 0003–0007 по порядку под контролем мигратора F, с проверкой до и после каждого шага. Сохранить соответствие старого ID и значений до нормализации, в том числе `percentage`. Не выполнять ни `db:push`, ни `db:seed`, ни `scripts/migrate-to-org-api-keys.ts` (B/F:31,60 удаляет ключи и аккаунты). Не вызывать обёртку, добавляющую definitions до сверки. Ошибка — удалить лишь временную копию, не исправлять историю на оригинале.
- [ ] Если журнал отсутствует, каталог точен и оператор подтвердил происхождение, восстановить **новую эталонную B** из закреплённых SQL и импортировать только проверенные данные из закрытой копии явной проекцией по PK/FK и допустимым NULL; сравнить обратно. Не помечать push как migrated. Отклонение, неизвестная предыстория, коллизия ключей или неоднозначный tenant требуют отчёта и сверенного решения до продолжения. Неполную F сверять по доказанному префиксу аналогично. После успешной нормализации сверить все 24 таблицы; никогда не применять SQL U поверх старых таблиц.
- [ ] Commit `feat(transfer): reject unverified source or target before import`.

### Task 2: Перенести платёжные области и учётные записи

**Files:** Create `S/identities.ts`, `T/transfer-identities.integration.test.ts`; Modify `X/main.ts`, `T/transfer-source.ts`. Modify `packages/types/src/referral-values.ts`, `R/src/service.ts` для происхождения импорта. Consumed U `R/src/programs.ts:715–799`, `R/src/participants.ts`, P04 `packages/auth/src/admission.ts`.

**Interfaces:** `importIdentities(tx:Transaction,batch:IdentityBatch,map:VerifiedMapping):Promise<Counts>`. `VerifiedMapping` — отдельно заверенный экспорт соответствий от владельца H, не чтение его БД из RefRef. Завести платформенные IDs и перечень старых ссылок до вставки зависимостей.

- [ ] RED `doNotInferOwner`: `expect(await grantedWorkspaceIds(portalOnly)).toEqual([]); expect(await buyerKind(tenant)).toBe('group'); expect(await acceptedOldKeys()).toBe(0)`. Проверить partner+merchant, несколько org, banned, service, неустановленный external_id и коллизию учёток.
- [ ] `pnpm -F @refref/referral test:db test/transfer-identities.integration.test.ts` → нет перенесённой пары/истории.
- [ ] В той же проверке `identityIsNotAnAddress`: merchant, portal-only без Workspace, service, banned с датой/без даты, verified/unverified и старый субъект встроенного виджета Console. `account_state` и `console_admission` сверить независимо, заблокированная/служебная запись не получает активный доступ, portal-only не получает Workspace при повторном входе. У старого `externalId`, совпавшего с пользователем Console, требовать адресную проверенную карту владельца, иначе остановить активацию этой интеграции. Сохранить связи старых программ и даты всех кодов; одинаковые slug разных проектов разрешаются соответствующим адресом, не по первому совпадению. Повторить команду после Task 2 и после P07a на импортированном стенде.
- [ ] Загрузить user/account и подтверждённые workspace membership без auth hooks автосоздания; U/доказанный merchant `console_admission=true`, portal-only=false, на неоднозначном аккаунте отказ. Для продукта вызвать существующий `insertProject(tx,fields,{workspaceId,author:'system:transfer',live,sandbox})` с `live.projectId=product.id`, проверенным уникальным slug и новыми секретами; разные ключи сред. До загрузки событий назначить ingress и customer_kind. Для old slug, который не удовлетворяет U, сохранить точную пару для `/r/`, не менять внешнюю ссылку.
- [ ] Добавить `transfer` в `systemPrincipals` (его нет в U), исключить из runtime `Principal` вместе с seed/webhook, не допускать его выбор через DTO. При подтверждённом внешнем ID вставлять с исходным participant ID, `provenance={principal:'system:transfer',operation:'import'}`, не через создающий уведомления публичный API. Для отсутствующего external ID не генерировать фиктивного покупателя: сохранить защищённое происхождение в исключениях, запросить доказанную карту или оставить доказанно неиспользуемую историю в архиве по решению владельца; финансовая связь блокирует. Привязка owner только при полном свидетельстве F. Проверить синтетический BA sign-in/reset, rekey, role/access diff, отклонение прежних ключей и повтор RED → PASS.
- [ ] Commit `feat(transfer): preserve identity provenance without inheriting access tokens`.

**Инвариант к Task 2 (A23–A28).** Источник номеров и сроков — прямой согласованный снимок, не первая порция BA или UI. В том же наборе переноса проверить 101+ членство, 101+ приглашение всех состояний и 101+ ключ Workspace. Отдельно сроки 365/730 дней, бессрочный, истёкший и отозванный. Сверить хранимую дату окончания, scope, состояние и решение по каждому ключу; при перевыпуске не продлевать до полных двух лет от даты переключения, остаток <24 ч решать согласованной ротацией до cutover, не округлять вверх. Не переносить действующие bearer-значения и не отдавать хеши через реестр. Для уже переведённых учётных записей проверить вход по прямой ссылке, поиск, доступ к отзыву последнего ключа и раздельный бюджет обращений P05; выводить расхождения и считать блокером. Повторить проверки и откат Task 2 с перечнем **ID**, не только числом строк.

### Task 3: Сохранить политику, принятые условия и ключи фактов

**Files:** Create `S/history.ts`, `T/transfer-history.integration.test.ts`; Modify `X/main.ts`, `T/transfer-source.ts`. Source F `D/drizzle/0003_tenant_scope_and_replay.sql:25–50`, `0004_first_payment_and_payout.sql:1–94`, `0005_partner_self_service.sql`, `0006_partner_terms_period.sql`, `0007_partner_effective_commission.sql`.

**Interfaces:** `importHistory(tx:Transaction,batch:HistoryBatch):Promise<Counts>`; зависимость от Task 2. Сохранять JSON в исходной семантике; пересчёт fingerprint только валидатором соответствующей версии, не новой версией UI.

- [ ] RED `oldTermsAndClaims`: `expect(target.terms).toEqual(source.terms); expect(target.referrals.map(r=>r.id).sort()).toEqual(sourceIds); expect(target.firstClaim).toEqual(flaggedEventId)`. Старые и новые условия, несколько программ, одно лицо с тремя кодами, archived после принятия, null program, referral без кода, включая повторную покупку после claim.
- [ ] `pnpm -F @refref/referral test:db test/transfer-history.integration.test.ts` → нет сохранённых immutable связей.
- [ ] RED `historyIsEvidenceNotReplay` и GREEN в `S/history.ts`. B `apps/api/src/routes/v1/track/purchase.ts:9–23,45–85` не доказывает валюту и продукт по одному externalId. Не выводить недостающие данные из современного default. Проверить `0003` по исходным связям, не наделять ключ правами по одному `reference_id`. Учитывать `percentage` как старое fixed **только** для доказанных комбинаций `0004:3–15`; прочие варианты, дубли и неясное происхождение требуют сверки до активации. Явно сравнить эффективную скрытую скидку Single, изменение шаблона и custom того же типа до/после. Перенести `revision`, исходные NULL и `rule.origin` по доказательствам; `unresolved` — не право выключить или автоматически включить правило.
- [ ] `transport=unknown`, если нет подтверждения пути приёма; `metadata.source` не доказательство. Не переоценивать старые события, не превращать статус в результат движка, не создавать согласие, назначенного получателя, ставку или историческое движение средств по текущим настройкам. Связать журнал сверки со снимком P03; спорный активный объект/обязательство блокирует выпуск. Разрешение custom по подтверждённому проекту, не всем проектам. Запустить команду выше повторно; ожидать по одному старому ID, нулю новых выдач/отправок, полным исходным значениям в закрытой сверке. Прогон P09a обязателен для каждой из независимых репетиций B и F.
- [ ] Загрузить programs и rules → terms → acceptance и текущие ссылки, не переиздавая редакцию. Затем code/link → referral → definitions → events → покупки/ресурсы → claims. Для циклической ссылки использовать новую nullable ссылку только до конца одной транзакции с deferred проверкой, утверждённый снимок не переписывать. Не создавать demo tenant, native event/paid-history или отправку webhook. Применить записанный F businessKey; для V1 исторический order восстанавливать только при однозначном доказательстве по правилам 0003, не по похожему JSON. Взаимоисключающие scope, дубли и противоречивые правила блокируют.
- [ ] Проверить first_claim только по реальному `first_purchase_event_id`, покупателю, product и snapshot flag, включая buyer-only, не по `min(timestamp)`. Согласованные до freeze, но не оплаченные факты — по защищённому списку H с исходной принятой версией либо закрыты до переключения. При отсутствии доказанной связи не отправлять их в worker. Повтор RED + `pnpm -F @refref/referral test:db test/partner-checkout.integration.test.ts` → ACK воспроизводим, нет ложной привязки и двойного права.
- [ ] Commit `feat(transfer): import accepted terms and purchase lineage without replay`.

### Task 4: Перенести обязательства и незавершённое исполнение

**Files:** Create `S/finance.ts`, `T/transfer-finance.integration.test.ts`; Modify `X/main.ts`, `T/transfer-source.ts`. Source `F/D/src/{payouts,reward-engine,partner-statistics}.ts`, P06 `R/src/partner/settlement.ts`.

**Interfaces:** `importFinance(tx:Transaction,batch:FinanceBatch):Promise<Counts>`, `auditMoney(source:Sql,target:Sql):Promise<Difference[]>`. Стороны сравниваются двумя независимыми способами, без вызова одной новой функции на обоих наборах.

- [ ] RED `cashAtCutover`: `expect(await auditMoney(src,dst)).toEqual([]); expect(await activeReservations()).toEqual(oldReservations); expect(await outgoingTransfers()).toBe(0)`. Изменить ровно одну сумму на 1 minor, компенсировать её на другой строке и требовать отказ даже при совпадении общей суммы.
- [ ] `pnpm -F @refref/referral test:db test/transfer-finance.integration.test.ts` → до импорта расхождение по ID и статусу.
- [ ] Преобразовать decimal через проверяемое целое `amount*100`, проверить дробный остаток и знак, NULL не превращать в ноль. Сохранить signed legacy, coupon, статусы, disbursed, reward IDs, reference, получателя и аудит. NULL event/rule у старой ручной награды не доказывает purchase: сохранить как отдельный тип исторического происхождения, если полная цепочка обязательства установлена. Нельзя дописывать недостающие rewards по сегодняшней ставке. Не снимать с `processing` после рестарта: тот же оператор и namespace, доказанное отсутствие второго перевода.
- [ ] Независимо сравнить по project, participant, currency, type/status число, сумму и ID; `sum(approved AND disbursed_at IS NULL)-sum(requested,processing,completed)` сверить с wallet; по code/дате проверить count, gross и комиссии после предварительной агрегации, без умножения. Отдельно сравнить все поля ACK, получателей и ссылки с H без передачи данных в CI. Повтор RED + P06 `partner-payouts.integration.test.ts` → 0 разниц. Неразрешённые исходы — заморозить до сверки и не открывать вывод.
- [ ] Commit `feat(transfer): preserve approved balances and unsettled transfers`.

### Task 5: Доказать повторяемость и возврат до переключения

**Files:** Create `S/verify.ts`, `T/transfer-rehearsal.integration.test.ts`; Modify `X/main.ts`. Output вне Git `evidence/transfer/{inventory,counts,deltas,replay,restore}.json`, доступ только ответственным.

**Interfaces:** `verify(source:Sql,target:Sql,mapping:VerifiedMapping):Promise<{blocking:number;unexplained:number;differences:Difference[]}>`. Для каждого PK ровно одно из `imported|reissued|revoked|archived|quarantined`; до выпуска 0 quarantined и 0 неподтверждённых решений. Отдельный digest логических данных без сырых значений и исключений, содержащих контакты.

- [ ] RED `interruptAfterEveryPhase`: прервать после каждой транзакционной границы; продолжить только при том же подписанном источнике и согласованной карте. `expect(run2.businessDigest).toEqual(run1.businessDigest); expect(run2.newPayments).toBe(0); expect(tampered.exitCode).not.toBe(0)`. Отдельно recovery из backup после потери новой БД.
- [ ] `pnpm -F @refref/referral test:db test/transfer-rehearsal.integration.test.ts` → неполный импорт ошибочно доступен без проверки.
- [ ] Повтор для уже совпадающего шага — проверить все полученные факты и ничего не менять; несовпадающий digest/неподтверждённая частичная запись → заблокировать цель и восстановить новую пустую копию. Запрещены слепой `ON CONFLICT DO NOTHING`, обход journal и overwrite. Дважды независимо пройти `transfer inspect`, `transfer import`, `transfer verify` на двух новых целях с одной картой ID. Новые секреты случайны; исключать их из сравнения байтов, проверять distinctness, среды и процедуру перевыпуска. Сверить очереди и отсутствие писем/денежных/внешних записей.
- [ ] GREEN: повторить RED и `pnpm -F @refref/referral test:db test/transfer-` на изолированном PG. Проверить `sourceCount = imported + reissued + revoked + archived + quarantined` для каждой из 24 таблиц с учётом source PK; отсутствие orphan/новых неучтённых записей/потери поля, отказ для чужой версии, тест U sandbox/live, сохранение старых replay. Восстановить на третьем экземпляре backup и сверить те же итоги; записать время, рабочий объём и пиковое место для выбора окна P10.
- [ ] Commit `test(transfer): fail closed on monetary drift or incomplete recovery`.

**Приёмка:** повторная репетиция и восстановление укладываются в согласованное окно, ноль необъяснённых записей, активы и права проверены независимо. **Откат:** новый экземпляр изолировать и сохранить защищённые доказательства для анализа, отозвать временные роли. До новых внешних фактов остаётся прежняя F. После записи в новой БД — только процедура P10; обратного SQL по принципу переименования таблиц нет.
