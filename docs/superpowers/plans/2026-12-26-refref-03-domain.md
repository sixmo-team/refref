# P03 — Границы данных и единичность операций Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** В чистой U-БД представить несовместимые понятия обеих версий без второй копии клиента, второго начисления или пересборки upstream-схемы.

**Architecture:** Переиспользовать `@refref/coredb` и U `Transaction`. Создать `pgSchema('partner')`, собственные модели и журнал поверх штатных миграций, без shadow-таблиц U. Инварианты на границе двух источников закрепить в PostgreSQL, чтобы конфликт остановил всю транзакцию до появления второго факта.

**Tech Stack:** Node 24, pnpm 11.20.0, Drizzle ORM и Kit, postgres-js, PostgreSQL 16, Effect, Zod, Vitest.

**Spec:** [единый проект](../specs/2026-12-26-refref-union-design.md) · после [P02](2026-12-26-refref-02-platform.md) · [матрица](../reports/2026-12-26-refref-matrix.md) I01–03, I11–12, P06a–09a, E11–12, E21, O06.

## Global Constraints

- **SKIPPED для локальной работы (P02.1 и внешние условия).** Готовность внешнего PG-стенда и полный прогон миграций не требуются для работы со схемами. Тесты с записью — только на новой одноразовой БД. [Рабочая ветка и порядок проверок](../specs/2026-12-26-refref-union-design.md#локальная-разработка).

- Режим и commits — [P01](2026-12-26-refref-01-lineage.md). Новая БД, UTC, локальный `TEST_DATABASE_URL` P02 только для DB-тестов. Никаких изменений существующего F или исторических SQL U. Исходная проверка `packages/coredb/test/schema.integration.test.ts` не заменяется проверкой расширения.
- `D=packages/coredb`, `R=packages/referral`, `X=D/partner-drizzle`. `X/0000_partner.sql`, `X/0001_partner_guards.sql` — номера расширения; `0002` P04, `0003` P05, `0004` P06. На каждом изменении модели обновить только `X/meta/_journal.json` и соответствующий snapshot, выполнить `pnpm -F @refref/coredb db:generate:partner`, проверить отсутствие неожиданного DDL. SQL guards через `--custom` и явную миграцию. Команды DB в задачах ниже с `pnpm turbo run build --filter=@refref/referral...` после смены exports.
- Оставить штатную последовательность R1–R5 `R/README.md:65–77`, запрет создания после блокировки проекта; сериализовать деньги **после** participant locks. R1 создаёт `participant.created` U: публикация только минимального проверенного DTO штатному endpoint проекта, не финансовый `Event`. Не смешивать с массовым импортом P09.

## Review Focus

1. Чистая БД, повтор, смешанный journal и смена только guards (Task 1).
2. Внешний ключ на чужой program/participant/owner и подмена акцепта (Task 2).
3. Регистр кода и две конкурентные вставки разными средствами (Task 3).
4. Один заказ одновременно поступил в обе модели либо под разными типами (Task 3).
5. Одновременный rekey, self-join и подтверждение владения не создают новую личность (Task 4).

---

Карта: модели и миграции — только D; правила членства и расчёта — только R; контракт поверх них — P04–06. `partner` недоступна снаружи через Postgres. Триггеры расширения на `public` принадлежат **только** X и перечислены отдельно для проверки следующего U.

**Порядок DDL.** Таблица в Task 2 — исходная спецификация для Task 1, не поздняя правка. Task 1 выпускает 0000 с моделями, Task 2 — 0001 со всеми SQL-ограничениями, включая обе защиты из Task 3. Сначала написать отрицательные raw-SQL проверки этих защит из Task 3 вместе с тестом Task 2, зафиксировать обе в том же commit. Task 3 отдельно меняет входы приложения и проверяет гонки поверх **уже готовых** SQL guard.

### Task 1: Подключить второй журнал к реальному runner и harness

**Files:** Create `D/drizzle.partner.config.ts`, `D/src/partner-schema.ts`, `X/0000_partner.sql`, `X/meta/{0000_snapshot.json,_journal.json}`, `D/test/partner-schema.integration.test.ts`; Modify `D/package.json`, `D/scripts/migrate.mjs`, `D/test/disposable-postgres.ts`, `D/src/index.ts`, `.prettierignore`.

**Interfaces:** Consumes `migratePrivate(url:string):Promise<void>` P02 и `startPostgres()` U. Produces `migratePartner(db:DBType):Promise<void>` в runner и export `partnerSchema` из D; `db:generate:partner` = `drizzle-kit generate --config=drizzle.partner.config.ts`.

- [ ] RED `fresh + repeated + foreign lineage`: создать две разные disposable DB; на второй установить F schema только в изоляции P09 либо создать свидетельство `public.org` без U baseline. `expect(secondRun.tables).toEqual(firstRun.tables); expect(firstRun.schemas).toContain('partner'); await expect(mixedRun).rejects.toThrow(/lineage/)`. Проверить, что после отказа чужая БД без следов изменений.
- [ ] `pnpm -F @refref/coredb test:db test/partner-schema.integration.test.ts` → нет второго журнала. В первом тесте дать runner реальное допустимое test-имя отдельным тестовым entrypoint, **не** ослаблять проверку DSN частного запуска.
- [ ] Под единым migration lock до DDL определить пустую БД либо точную известную цепочку U по hashes, порядку, каталогам и guards. Сначала штатный migrate, затем `migrate(db,{migrationsFolder: partnerFolder, migrationsSchema:'drizzle', migrationsTable:'partner_migrations'})`. Первый DDL создаёт schema и `partner.project_policy(project_id PK FK project, ingress, customer_kind)`. Отсутствие политики = только U; явное значение `partner` для H, `mixed` для аттестованных раздельных потоков, создание только доверенным администратором. `schemaFilter:['partner']`, не создавать заново public objects; внешние FK, не выразимые без лишнего DDL, вынести в X/0001.
- [ ] В U `test/disposable-postgres.ts:63–83` хешировать обе последовательности с разделителем и именами, применить их в том же порядке в template. Не менять отказ non-local/`fsync=on`. Исключить из prettier только генерируемые X/meta. Повтор RED и `pnpm -F @refref/coredb test:db test/schema.integration.test.ts` → две неизменные цепочки и работающие U guards. Для следующих задач дополнять **новой** миграцией или допроектировать 0000 до применения: модели Task 2 включить в первоначальную генерацию **до первого GREEN Task 1**, не редактировать применённую 0000.
- [ ] Commit `feat(db): migrate the isolated partner schema after upstream` с исходными моделями Task 2, не смешивать journal F.

**До генерации `0000_partner` (дополнение Task 1 по [матрице B/F/U](../reports/2026-12-26-refref-selfhost.md)).** Не изобретать три физических схемы. Расширить модель ниже и `D/test/partner-schema.integration.test.ts` в том же шаге. RED `classicIsNotNative`: определения с одним `type` и разными ID не дублируются; два проекта не разделяют допуск к одному custom; запись с NULL participant и без суммы, но с `orderId` в допустимом web classic проходит, тот же запрос не может стать frozen purchase или first claim. Проверить `pnpm -F @refref/coredb test:db test/partner-schema.integration.test.ts -t classicIsNotNative` до модели и после Task 2.

- `event_definition` — общий справочник `UNIQUE(type)` (B и F `0000_flashy_infant_terrible.sql:62`), ID, имя, описание и config. В `project_policy` разрешённые custom ID по проекту, исходно пусто; не раскрывать определения соседям. Импорт сохраняет ID **до** запросов P05, чистый путь P05 получает встроенные по type атомарно. Не переносить demo seed. При миграции B/F с собственными определениями не давать права по совпадению имени.
- `program.revision` для CAS. `rule.origin` = `template`, `custom` или `unresolved`, исходные nullable `priority` и `isActive` не превращать по умолчанию в активные. Снимок classic содержит выбранную редакцию, правила, значения, получателей и основания пропусков. Поздняя правка или переключение шаблона не меняет его.
- `event.transport` = `api`, `web`, `unknown` независимо от клиентского `metadata.source`. Неизвестный источник при импорте не запускает обработку. Отделить результат процессинга от ручного статуса. Для ручных переходов — дописываемый журнал `partner.event_status_history(project_id,event_id,actor_id,from_status,to_status,changed_at,reason)` с составным FK на событие, существующим пользователем, запретом UPDATE/DELETE и теми же правами, что у события. Решение и запись истории атомарны. Нет придуманной истории переходов до импорта.

### Task 2: Защитить связи, неизменяемые снимки и допустимые NULL

**Files:** Create `X/0001_partner_guards.sql`, `X/meta/0001_snapshot.json`; Modify `X/meta/_journal.json`, `D/test/partner-schema.integration.test.ts`. Состав моделей `D/src/partner-schema.ts` для первой генерации выше:

| Таблицы `partner` | Обязательный ключ/связь и данные |
|---|---|
| `program, rule, terms, acceptance` | `program.id` глобальный внутри partner, `UNIQUE(project_id,id)`; шаблон, mode/version, даты, status/config, подтверждённая экономика. `rule` хранит исходный ID, config/priority/active; `terms` — неизменяемые body, effective rules, dates, economics, fingerprint, publisher. Акцепт на `(project,program,user,participant,terms)` с временем, FK к точному владельцу и редакции. |
| `account_state, owner, identity` | Состояние `user_id` (ban, service, сроки, основание), отдельно проверенный `owner` с immutable verifier, evidence, timestamp. UNIQUE `(project,user)` и `(project,participant)`; `identity` — привязка адаптера к native participant и kind, включая защищённую внешнюю связь tenant H. |
| `code, link, code_key` | Для code сохранить ID, program, participant, active, исходные createdAt/updatedAt и значение. Для link старые productSlug и slug, их точный ключ поиска `(productSlug,normalizedSlug)`, codeId, destination. `code_key` — общий индекс арбитража Task 3. |
| `event_definition, referral, event, purchase, first_claim` | Сохранить F ID, businessKey, источник, время, status, исходные immutable metadata, checkout snapshot, стороны, rule set, paid minor/currency, связь referral с конкретным code. `event` без программы/участника только в тех classic ветках F, где это допустимо; историческая неизвестная привязка не даёт нового права. `first_claim` PK `(project,buyer)`, FK именно на first-only paid event этого покупателя. |
| `commission, resource_owner, resource_alias` | `commission` хранит также исторические non-cash rewards F: type, rule, event, beneficiary, initial status/amount, currency, legacy disbursedAt, metadata; UNIQUE `(project,event,rule,participant)` для начислений с доказанным ключом. Не переписывать исходные signed minor. `resource_owner` и alias — Task 3. |

**Interfaces:** Consumes реальные поля [P09](2026-12-26-refref-09-transfer.md); Produces SQLSTATE `23503` чужая ссылка, `23505` дубль, `23514` нарушение инварианта, интерпретация `knownFailure` U. Столбцы имён выше логические, Drizzle использует camelCase поверх snake_case SQL.

Для P07a сохранить `program.config` classic без преобразования схемой U (значения темы, шесть CSS-переменных, значки, каналы, default и пользовательский текст); рендерить только допустимые значения. Зарезервировать отдельное происхождение identity для субъекта установленной Console: тот же внешний текст не даёт прав старого участника. Для B signup допускается `event.program_id=NULL` при известной программе `referral`: всегда FK `(project_id,referral_id)`, плюс составной FK с программой, когда она задана. Это не frozen claim. Сохранять семантику входа B/F отдельно от транспорта `api/web`; не переопределять профиль по полям запроса. В `classicIsNotNative` добавить разрешённую пару B, запрет чужого проекта с NULL и несовместимой заданной программы, два vanity по разным историческим productSlug.

- [ ] RED `rejectCrossScopeAndTamper`: `await expect(insertOtherOwner()).rejects.toMatchObject({code:'23503'}); await expect(changeTerms()).rejects.toMatchObject({code:'23514'})`. Через реальный postgres-js отдельно проверить замену project при тех же скалярных ID, NULL обход, удаление и повтор/гонку акцепта.
- [ ] `pnpm -F @refref/coredb test:db test/partner-schema.integration.test.ts -t rejectCrossScopeAndTamper` → ошибочно разрешённое действие до guards.
- [ ] FK от каждой зависимости включают `project_id` и требуемые `program_id/participant_id` на уникальную совокупность родителя, `CHECK` проверяет согласованную полноту nullable связей. Запретить UPDATE/DELETE изданных условий, claims, покупок, владельца/акцептов и финансовых фактов; у `event` разрешить только явно допустимый переход обработки/ручной classic с аудитом. Для исторических ссылок `ON DELETE RESTRICT`, без каскада при удалении пользователя. Добавить индексы чтения по project/owner/range и `(project,code_id,occurred_at)`, не дублировать unique. В SQL guards сразу включить Task 3 до первого применения 0001.
- [ ] Повторить RED, проверить insert из другого workspace, membership после rekey, raw SQL и отказ DDL runtime. Убедиться, что для `public` hash всех исходных миграций прежний, `db:generate:partner` не выдаёт повторных изменений. Временный недостоверный источник должен блокировать, а не превращаться в ссылку по email.
- [ ] `classicIsNotNative`: при одинаковой метке `metadata.source` выполнить web/API и сравнить сохранённые снимки; чужая активация custom, повтор обработки unknown, UPDATE журнала и статус без аудита должны быть отклонены на соответствующей границе. Проверить, что обычные API U и оба пути partner P05 по-прежнему используют разные процедуры. Функциональные вызовы — тесты P05, не дублировать движок в SQL.
- [ ] Commit `feat(db): enforce partner ownership and financial lineage` вместе с триггерами 0001, тест их поведения ниже.

### Task 3: Не дать двум моделям получить одну продажу или один код

**Files:** Modify `D/test/partner-exclusivity.integration.test.ts` (создан в Task 2), `R/src/index.ts`, `R/test/isolation.integration.test.ts`, `R/src/programs.ts` (реакция на занятую генерацию), `R/src/{events,adjustments,history}.ts` (допуск потока до intake). Create `R/src/partner/scope.ts`.

**Interfaces:** Consumes `apiSource(tx,projectId)`, `partner.project_policy`. Produces `requirePartnerScope(tx:Transaction, projectId:string, programId:string):Promise<void>`; `partner.resource_owner` PK `(project_id,source_namespace_id,resource_type,external_resource_id)` → `(engine, purchase_id)`; alias указывает на тот же ключ.

- [ ] RED `sameSaleTwoIngresses`: два независимых соединения, барьер перед insert, `expect(settled.filter(x=>x.status==='fulfilled')).toHaveLength(1); expect(await countFinancialRoots()).toBe(1)`. На тестовом проекте `mixed` столкнуть одну продажу U и F, затем независимые invoice/order U с одинаковым текстом. На проекте H отвергнуть и произвольный generic purchase, и adjustment к нему. Не запретить несколько законных U benefits одной покупки.
- [ ] `pnpm -F @refref/coredb test:db test/partner-exclusivity.integration.test.ts` → до guards оба обработчика могут записать корень. Повторить с U-кодом `Abc1234567` и F `abc1234567`, с двумя различными U по регистру и конкурентным выключением.
- [ ] `AFTER INSERT` на `public.purchase` и `partner.purchase` записывает один ресурс под unique в том же tx; в нативном U-only проекте не блокировать никакие U-факты. На включении mixed заполнить существующие ресурсы под блокировкой записи, проверить предыдущие adjustments и refs. Для H запрет generic финансовых записей также до intake и при прямой вставке `public.purchase_adjustment`; для чужой коррекции на mixed сверять owner, не давать pending adjustment перейти на другой путь. Alias старого заказа резервирует второй уникальный ключ под тем же корнем, без второй продажи. Проверять актуальную политику до переключения; запрет изменения при незавершённых операциях. Не допускать произвольного заполнения/удаления реестра DML-ролью, функции с ограниченными правами, квалифицированные имена и фиксированный search_path.
- [ ] Для кодов в `code_key` хранить `(normalized,engine)` как **одну строку на нормализованное значение** с PK normalized. `INSERT ... ON CONFLICT(normalized) DO UPDATE SET engine=EXCLUDED.engine WHERE code_key.engine=EXCLUDED.engine RETURNING engine`; отсутствие результата — 23505. Нативные ограничения literal U и normalized F обеспечивают внутреннюю уникальность. Не освобождать использованные коды; backfill по текущим U до включения. Обработать конфликт при автогенерации внутри savepoint/ограниченного retry, выбранный пользователем не заменять. GREEN: тот же тест, затем `pnpm -F @refref/referral test:db test/isolation.integration.test.ts test/programs.integration.test.ts test/intake.integration.test.ts` → оба порядка сериализуются, cross-project отказ без остатка события.
- [ ] Commit `feat(referral): enforce source policy and code ownership across ingress paths`.

Контроль истории для Task 3: не импортировать F в `public.purchase` и не выдавать манифест U за доказательство первой оплаты на всём H. Переход на `mixed` требует фиксированной карты непересекающихся областей покупок, включая одну и ту же организацию под разными externalId. Для проверки first/once запретить включение при пересечении или неизвестной полноте. Тест: после frozen-покупки и смены владельца нельзя получить ещё одну first-награду U из той же области. При разделённых областях U manifest остаётся точным по собственным покупкам.

### Task 4: Вывести API владения из общей идентичности U

**Files:** Create `R/src/partner/membership.ts`, `R/test/partner-membership.integration.test.ts`; Modify `R/src/index.ts`, `R/src/participants.ts` только для ограничения rekey защищённых H ID. Source F `packages/coredb/src/partners.ts:58–216,515–575`.

**Interfaces:** Consumes U `Transaction`, `ensureParticipants`, `lockProgramParticipant`, `participantByRef`, `principalRef`. Produces `joinProgram(tx:Transaction,userId:string,programId:string,termsId:string):Promise<{participantId:string;codeId:string}>`, `requireOwner(tx:Transaction,userId:string,projectId:string):Promise<string>`, `verifyOwnership(tx:Transaction,input:{projectId:string;userId:string;participantId:string;actorId:string;evidence:string}):Promise<string>`.

- [ ] RED `ownerCollision`: два одновременных join, отдельный захват уже существующего individual без evidence, смена external ID, повтор. `expect(a.participantId).toBe(b.participantId); expect(a.codeId).toBe(b.codeId); expect(await ownerAfterRekey()).toBe(a.participantId)`. При любом отказе нет лишнего участника, кода или письма.
- [ ] `pnpm -F @refref/referral test:db test/partner-membership.integration.test.ts` → нет операции.
- [ ] Из подтверждённой сессии проверять user и `account_state`, а из программы — единственный project. Сначала read-only owner lookup; для нового взять R1 external lock и повторно проверить занятость ID, не присваивать прежнюю запись или retired alias. Если свободно — создать individual через native primitive с actor=user из сессии; отдельное согласованное админское доказательство — единственный способ привязки существующего. R2 → lock программы/владения, перечитать status, условия и актуальность, затем вставить owner, код и acceptance атомарно. Уникальность — в БД, конфликт перечитать только для того же владельца. Текущий код не менять при повторном акцепте. У H запретить generic rekey защищённого buyer, не блокировать обычные U rekeys.
- [ ] Повторить RED и `pnpm -F @refref/referral test:db test/rekey.integration.test.ts test/isolation.integration.test.ts` → без склейки kind, выдачи чужого ID или мутации акцепта. Прямой вызов `requireOwner` без подтверждения, после ban или чужим user не даёт данных.
- [ ] Commit `port(partner): bind verified owners to native participants`.

**Приёмка:** двойной migrate воспроизводим; обе схемы проходят реальный PG; U public API без partner-политики ведёт себя как прежде. **Откат:** до внешних записей вывести из обращения только новый экземпляр; хранить старый read-only. Исправление применённого DDL — новая миграция вперёд, не перезапись журнала, не снятие guards. После импорта — P09/P10.
