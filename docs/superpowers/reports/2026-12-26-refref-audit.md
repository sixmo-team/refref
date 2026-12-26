# RefRef: что объединять и на каких условиях

Срез 26.12.2026 · **аудит и проект для согласования**, не сделанный перенос. Сверены видимые публичные `main` и локальные источники H/M; не производственные базы, журналы доступа или релизы. Все пути с меткой B/F/U разрешаются от дерева соответствующего SHA. Ссылки на `main` в документах H не являются pin.

**Рекомендация:** принять историю и ядро U, вернуть в него проверенные правила и эксплуатационные возможности F самостоятельными коммитами. Не обновлять работающую F командой `pull`, не сбрасывать её `main`, не вести два независимых сервиса. В U есть смысл ради самостоятельных API и Console, доказуемой атрибуции, исторических ограничений, корректировок, доставки и тестов. Простое переключение уничтожит текущую интеграцию H, рабочую модель партнёра и вывода. Если выпуск этих функций нужен немедленно, сопровождать F до готовности переноса и закрыть относящиеся к F риски отдельно.

| Где искать ответ | Что именно проверено / спроектировано |
|---|---|
| [Единая матрица](2026-12-26-refref-matrix.md) | Происхождение, различия, решение и проверка каждой группы функций, включая внешние продукты |
| [Реестр путей TSV](2026-12-26-refref-paths.tsv) | Все 1 376 путей объединения деревьев, Git blob каждого источника, rename, вид конфликта, тест, ориентир по этапу |
| [Основная система H и M](2026-12-26-refref-consumers.md) | Что сейчас делает каждый потребитель и чего требуют декабрьские планы, какие условия блокируют продажи |
| [Скрипты, передача данных, сеть](2026-12-26-refref-network.md) | Точки входа и назначения, условия вызова, фактические риски, меры и проверки |
| [Проверка цепочки поставки](2026-12-26-refref-supply.md) | Рабочие зависимости против demo и tooling, методы, охват и ограничения; все соответствия `версия × GHSA` |
| [Повторный аудит self-hosted](2026-12-26-refref-selfhost.md) | Сравнение B/F/U, удалённое и недоступное, проверяемые условия восстановления, границы Cloud и лицензий |
| [Проект и последовательность](../specs/2026-12-26-refref-union-design.md) | Границы, инварианты, открытые решения и 13 связанных планов |

## 1. История и масштаб

| Снимок | Commit | Роль | Файлов | Таблиц¹ | Тестовых файлов² |
|---|---|---|---:|---:|---:|
| B | [81af934fec3b20990a4d9af7ed472d0d14d73a82](https://github.com/amicalhq/refref/tree/81af934fec3b20990a4d9af7ed472d0d14d73a82) | Единственная общая база, 20 марта | 577 | 21 | 18 |
| F | [3c7a0d0a451d11775af01e9c546d1c5fa4b31686](https://github.com/sixmo-team/refref/tree/3c7a0d0a451d11775af01e9c546d1c5fa4b31686) | sixmo-team/main | 657 | 24 | 37 |
| U | [3ea17bf7766e6e3a34aa70f9742c40ba4bc64827](https://github.com/amicalhq/refref/commit/3ea17bf7766e6e3a34aa70f9742c40ba4bc64827) | amicalhq/main, 9 декабря | 883 | 54 | 128 |

¹ Последний snapshot `packages/coredb/drizzle/meta`, не число таблиц в конкретном проде. ² Имена по `\.(test|spec)\.(tsx?|m?js)$`, без вывода о проценте покрытия или успешности. Содержимое `apps/`, `packages/`, root scripts и CI учтено, включая удалённые upstream файлы.

`git merge-base --all F U` дал B. `git rev-list --left-right --count F...U` → **14 / 1**. Один upstream-коммит — не одна функция: родитель ровно B; коммит выпуска Core заменяет прежнюю реализацию. Внешнее происхождение подтверждено совпадением SHA с `ls-remote` на момент исследования. Подпись Git U отсутствует (`%G? = N`); это не аутентификация автора. У веток нет промежуточного публичного ряда небольших Core-изменений, который можно безболезненно перенести cherry-pick.

| Изменение | Файлов (`--find-renames`) | Строк + / − по Git |
|---|---:|---:|
| B → F | 297 | 54 615 / 23 238 |
| B → U | 1 233: 679 A, 373 D, 146 M, 35 R | 196 277 / 68 265 |
| F → U | 1 309 | 193 062 / 96 427 |

Размер включает lock, generated, SQL, тесты и документы, не равен объёму ручной разработки. У F и U 173 общих пути, лишь 23 с одинаковыми байтами; 484 пути есть только в F и 710 только в U. Имена файлов, изменённые строки, пути конфликтов и логические конфликты — **разные** метрики.

**Чем занимался форк** (короткие SHA из [истории F](https://github.com/sixmo-team/refref/commits/3c7a0d0a451d11775af01e9c546d1c5fa4b31686), тематическая группировка, не цитаты): `6310221` изоляция dev; `c930f8f` first payment и cash/payout; `a0ab149` tenant/auth; `f51bd10` API/SDK; `3414943` UI; `f4a221a` SQL-проверки; `73b55e4` документация. `a03308f` — merge c родителями `81af934` и `73b55e4`, не отдельная версия бизнес-правил. Затем `d1ecedc` зависимости/инструменты, `7fe4ccd` Postbox, `99cc73d` self-service партнёра, `484024d` виджет, `dcca042` gateway-тесты, `3c7a0d0` документация. Принимая дерево U как есть, нельзя сохранить эти свойства только присутствием F в истории.

### Реальные конфликты и ложное чувство безопасности

Изолированный `git merge-tree --write-tree --name-only --messages F U` завершился с конфликтами (exit 1). Никаких merge, записей индекса или переключений в рабочем репозитории. **193 уникальных конфликтных пути**: 106 изменены F и удалены U, 83 content и 4 add/add. В частности `apps/webapp` 75, `apps/api` 13, `packages/widget` 12, `packages/ui` 12, `packages/refref-better-auth` 11, `apps/e2e` 11, `packages/coredb` 6, `apps/refer` 6. Здесь нет оценки в часах. Фильтры `merge_tree` и `U_renamed_from` в TSV дают конкретные пути. `both-auto` требует проверки, а `check_in_P` — ориентир по области, не готовое разрешение. Результат зависит от SHA, версии Git и rename detection.

**Пример без текстового конфликта.** В виртуальном дереве `packages/coredb/drizzle/meta/_journal.json` получилась последовательность `0000_baseline,0001_guards,0003_tenant_scope_and_replay,…,0007_partner_effective_commission`. [U baseline:30](https://github.com/amicalhq/refref/blob/3ea17bf7766e6e3a34aa70f9742c40ba4bc64827/packages/coredb/drizzle/0000_baseline.sql#L30) уже создаёт `apikey.reference_id`; [F 0003:9–19](https://github.com/sixmo-team/refref/blob/3c7a0d0a451d11775af01e9c546d1c5fa4b31686/packages/coredb/drizzle/0003_tenant_scope_and_replay.sql#L9-L19) рассчитана на прежний `user_id`. Это несовместимый DDL, а не прогнанная миграция. Замена журнала на один U тоже не переносит ни одного F-обязательства. Аналогичные смысловые пересечения: `program`, `participant`, ключи BA и DTO покупки. Отсюда отдельная история новых миграций и импорт с проверкой на новой БД.

## 2. Что изменилось в последнем коммите U

B — старый Product/Org и встроенные страницы/сервер Webapp. Исходная точка B видна в [`apps`](https://github.com/amicalhq/refref/tree/81af934fec3b20990a4d9af7ed472d0d14d73a82/apps), [`packages/coredb/src/schema.ts`](https://github.com/amicalhq/refref/blob/81af934fec3b20990a4d9af7ed472d0d14d73a82/packages/coredb/src/schema.ts). F продолжает эту модель, U заменяет её. Подробные доказательства по файлам — в соответствующих строках матрицы.

| Область | B → F | B → U | Что нельзя потерять |
|---|---|---|---|
| Контур приложения | Next.js/tRPC и собственные страницы продавца и участника; Compose, loopback gateway, раздельные роли PG | `apps/core`, отдельные SPA `apps/{auth,webapp}`, `packages/{api-contracts,referral}`, Fastify, Effect, OpenAPI; demo ACME | Контракты U, самостоятельное защищённое развёртывание F и проверяемые пути входа не demo |
| Границы владения | Product, Org, проверенный owner, сервисные аккаунты, scoped ключи | Workspace, проекты Live/Sandbox, группы и индивидуальные участники, переименование внешнего ID, происхождение | `tenantId` H — покупатель, не workspace продавца. Portal login не выдаёт доступ в Console |
| Момент атрибуции | Рефкоды, signup, бизнес-ключи, принятый снимок и первая оплата | Переход/Touch, handoff, identification, signup, purchase, namespaces, дедупликация, политики, история покупок | Не заменять уже принятое распределение сегодняшней политикой U; исключить двойное начисление на один заказ |
| Условия и деньги | Self-service с опубликованными редакциями, точное согласие, скидка, cash/coupon, одобрение и частичный вывод | Версии, benefits, ограничения выдачи, custom units, журнал, adjustments, void, fulfillment, повторяемые webhook | Награда U и реально исполненный банковский перевод — не одно и то же. Portal, payout и отчёт по коду остаются |
| Поверхность интеграций | `track/signup`, `track/purchase`, `referrals/resolve`, старые short links и browser/Better Auth SDK | Прямой приём фактов, новая аутентификация и SDK `@refrefhq/better-auth`, ссылки и виджет с другими контрактами | Стабильные интеграции по разным явно проверяемым входам, общие права и модель пользователя без угадывания версии по телу |
| Что не перешло | В F всё ещё есть `apps/www`, `apps/e2e`, Postbox, private gateway | Их прежних реализаций нет; `apps/acme` и `demo:check` — не полная замена | Отдельная безопасная публикация сайта, реальная почта, ролевая браузерная регрессия и private API |

**Ограничили бесплатную версию?** [README U:22–33](https://github.com/amicalhq/refref/blob/3ea17bf7766e6e3a34aa70f9742c40ba4bc64827/README.md#L22-L33) прямо относит к Cloud готовые интеграции провайдеров, автоматическую выдачу и выплаты с налоговыми данными, партнёрские заявки и портал, managed hosting, доставку почты, custom link domains и поддержку. Это описание границ поставки, не доказательство, что всё это было в B и теперь заблокировано. В частности, F самостоятельно добавил портал и **ручную** выплату, не эквивалентные всему Cloud. U поставляет полноценный движок, тестовые интеграции и способы выдачи силами продукта/оператора. В изученном пути запуска self-host не обнаружен обязательный платный ключ RefRef или счётчик бесплатных продаж. Конкретные лимиты защиты API, бизнес-ограничения и ограничения UI не являются тарифом. Наличие собственного nginx не означает наличие Cloud-автоматизации доменов.

`LICENSE` в B/F/U один и тот же blob `29ebfa545f5580919a4e884d7014d7a3eb2df762` ([AGPLv3](https://github.com/amicalhq/refref/blob/3ea17bf7766e6e3a34aa70f9742c40ba4bc64827/LICENSE)); у U [SDK Better Auth отдельная MIT](https://github.com/amicalhq/refref/blob/3ea17bf7766e6e3a34aa70f9742c40ba4bc64827/packages/refref-better-auth/LICENSE). Не распространять MIT на весь продукт. Проверка обязательств сетевой выдачи изменённого сервиса и сторонних компонентов нужна до выпуска; это не юридическое заключение.

## 3. Что проверять, помимо совпадения исходников

F: 15 webapp test/spec, 4 API, 4 SDK, 2 redirect, 2 Playwright, 2 widget, 4 корневых инфраструктурных и ещё 4. U: webapp 30, referral 28, API 14, widget 12, Core 10, api-contracts 8, обе auth-области 6, ACME 5, refer 4, types 4, SDK 3, coredb 2, attribution и id по 1. Нет взаимозаменяемости по количеству. Примеры: F `apps/webapp/src/server/api/{referral-first-payment,partner-self-service}.integration.test.ts` проверяют реальные денежные ограничения и повторы; в U `packages/referral/test/{isolation,adjustments,custom-rewards,webhook-events}.integration.test.ts` проверяют другой жизненный цикл. F `.github/workflows/ci.yml` запускает установку, type-check и `test:run`; U добавляет frozen lock, формат, build/lint и отдельную DB-проверку. Наличие workflow не доказывает запуск конкретного сценария.

P01 требует перенести ожидания до удаления исходной реализации. P02 получает контролируемые baseline; P03–07b добавляют отрицательные сценарии, гонки и реальные клиенты; P08 вызывает H; P09 сверяет импорт; P09a проверяет автономность; P10 — в том числе восстановление после потери подтверждения. Сравнение описывает исходники, не работу production. [Изолированные проверки чистых функций](../tests/selfhost-contracts.mjs) повторного аудита не запускают установку, приложения, штатные наборы тестов, миграции или коммерческие сервисы. Они не доказывают готовность к выпуску и длительность простоя.

## 4. Безопасность: что делать до первого запуска

- **Подтверждён риск раскрытия:** U `packages/auth/src/mail.ts:34–44` выводит action URL в лог вместо реальной доставки. У F публичные формы `apps/www` передают сведения стороннему обработчику при отправке, в том числе через GET. Это разные условия, не фоновая отправка всей БД. P02/P04/P07 — убрать вывод и стороннюю передачу, доказать тестовыми метками; при фактической эксплуатации проверить доступ к логам и отозвать действующие токены при возможном раскрытии.
- **Контролируемый, но существенный сетевой путь:** U `packages/referral/src/webhooks.ts` содержит не только queued delivery, но и тестовую отправку; отключение worker не является сетевой изоляцией. P02 ограничивает все вызовы до DNS, проверяет фактические соединения и отделяет ACME. Для F проверить явное включение виджета с данными оператора, скрипты сборки/подгрузки, внешнюю почту, legacy сайт и привилегированные maintenance/cleanup. Не запускать мигратор ключей F для перехода на U.
- **Зависимости:** 1 898 уникальных пар npm-имя/версия двух lock-файлов; 161 совпадение `пара × GHSA`, 116 различных GHSA. F: 33 (2 critical, 10 high), U: 107 (7 critical, 39 high). Суммы не складываются из-за перекрытия. Это не число воспроизводимых уязвимостей production. Приоритеты по реальным importer и видам использования, полный перечень и механика проверки — [в отдельном отчёте](2026-12-26-refref-supply.md). Обновлять совместимыми группами, проверять peer и транзитивные версии, сохранять привязку к digest, не делать blanket override.
- **Подтверждений бэкдора, намеренной кражи секретов или шпионского назначения не найдено** в проверенной выборке исходников/скриптов/архивов. Это не аттестация отсутствия. Динамика контейнеров, сборок, установщиков, CI и реальные разрешённые каналы требуют независимой проверки P02 и P10. Проверка integrity не доказывает добросовестность опубликованного пакета.

## 5. H/M: какие данные определяют решение

H `ai-backend-marketing-agent@c183924c755c0c8149352948d78aa755e5659969`, M `ai-marketing-agent-user-mobile@08daa618fa986e94de3e40b5e9872e444112e339`. Это SHA кода плюс **рабочие материалы H**, а не утверждение, что вся декабрьская дорожная карта уже в Git. Изучены `AGENTS.md`, `.planning`, API и cutover-регламенты, серверная и мобильная реализация. [Полная привязка файлов, ожиданий и ограничений](2026-12-26-refref-consumers.md).

**Сейчас:** Hono проверяет пользователя и текущую организацию, H принимает строки договора F в RUB и применяет собственную калькуляцию первой оплаты. Строгий ACK, приватный origin, один секрет, ключ заказа `checkout.id`. M открывает партнёрскую ссылку, но не делает заказ в RefRef напрямую. Подтверждение после фиксации платежа может потеряться; повтор по GET не равен гарантированной доставке. **План H:** единичный владелец, EE Free через H, NocoBase 3 для сотрудников, банк и независимое доказательство суммы, `invoice.id`, период, нулевой итог, adjustment, не сохранение калькулятора F как второй цены. Нельзя считать CE overlay испытанной EE, выбор Better Auth для H — готовой миграцией или общим SSO с RefRef, отсутствие ответа банка — отказом, а оплаченный ACK — выдачей клиенту прав.

**Проектное решение:** сохранять портал, награды, версионированное согласие и вывод в RefRef. Сохранять F без принудительного запуска нового биллинга. Коммерческий переход отдельно меняет H/M; нет автоматического права на него после успешного Git merge. До него нужны подтверждения владельцев и ревизии из P08 и P10.

**Отдельная граница H/M.** По планам H `2026-12-26-better-auth.md:53–64,94–104`, `…-better-auth-data.md:84`, `…-better-auth-sessions.md:101` и `2026-12-20-refref.md:26–47` переход O5/G требует восстановления ранее принятого платежа без текущего профиля и GET. Это не внедрение нового биллинга. Условия Offer идут после G. В M `docs/superpowers/plans/2026-12-26-better-auth-mobile.md:113–119` SHA-256 `b8c1fece7215f3a48665a8cdbef3d657619858c4dbb887d3a9853a8e23963f56` право карточки привязано к владельцу с `manageBilling` и подтверждённым `already_paid`. Это план, не описание уже выпущенного клиента. При изменении любого входа H/M повторить сравнение его контрактов до допуска P10.

<details><summary>Отпечатки 29 локальных входов H (SHA-256 байтов, нормализации нет)</summary>

```text
06c6f833ce6aa6e12607b4b1c62de740825e84fb365570c91ad4dacbe9cca4f1  docs/superpowers/plans/2026-12-20-api-governance.md
d2c9e283c3ae5d6fedbc172c9c5e59320a835dbcaa1d6cd5e9544d9cb2eb8db3  docs/superpowers/plans/2026-12-20-creative-quotas.md
19a77d929bbd8214e162bae79493c64952f348be7bf2244accf8bd0281780c32  docs/superpowers/plans/2026-12-20-meteroid-entitlements.md
d8a0f4451f30439ac4d35aa05844391e2d26b81199b5972701c449a18e6b0b68  docs/superpowers/plans/2026-12-20-meteroid-payments.md
98b71cceca6c9774c4ea7f760ca25479e77b0f3db87442a432e89b52cb8a9da7  docs/superpowers/plans/2026-12-20-mobile-api-sdk.md
b66decc1e9f73b6f258792dd5605b961a12efecd94b32cb12cb4f199c174b5ec  docs/superpowers/plans/2026-12-20-omniroute-entitlements.md
08b6439571464573145922cf24507ff2f2054d91d859332906e6210f00091ba2  docs/superpowers/plans/2026-12-20-refref.md
c7c8096fdfe5349c9bb8996ba91274667a868a90c55e47fa44831cb03c2a712d  docs/superpowers/plans/2026-12-20-task-admission.md
149716cd8c3d21ea9aa9b03736e8207e08385b24edddeb90c72fff0d256ae9f7  docs/superpowers/plans/2026-12-23-administration.md
01896d7189144ca85aaa7a3aeae19bee760b03037fe97c5fa3d058ffad3c4807  docs/superpowers/plans/2026-12-23-opentelemetry.md
8a7f8bb10946974b5f9dd07d2cdb1d12c3580be228b32a3cf5398f073f5a9cf9  docs/superpowers/plans/2026-12-26-better-auth-data.md
686612bcb7507b58cf64a013c5658763c6a6f180f3a95388a5db52a233b529fa  docs/superpowers/plans/2026-12-26-better-auth-login.md
043fbbc36a580ef564ee6d41ce018038b719f9b9e2dd97cadb447a75df096328  docs/superpowers/plans/2026-12-26-better-auth-revocation.md
fc7c5febb5914c2eeff55ddc1dd5c556c89bc75943c9fdab82f128b2f6f7270c  docs/superpowers/plans/2026-12-26-better-auth-sessions.md
15acbaa4e2308f57577289874d2633297ed88f4b89baee307c479dc77dabaf68  docs/superpowers/plans/2026-12-26-better-auth.md
d0209cce44fd9abc754be1902c1e42f0d199fff78b76b7a28965229c8bdcc02f  docs/superpowers/plans/2026-12-26-organization-access.md
1e4fdf280a9929a14dd1a59730f92fb918282daca44ae86bf13feba245f689a9  docs/superpowers/reports/2026-12-20-billing-access.md
13564521bdc6dc109d782583384d7551dcfc84e70545a521bbc040b11f5ff7e0  docs/superpowers/reports/2026-12-20-billing-adjacent.md
c05148d4cb1e27b003d4619d2fca37da55bba8aad3c3f11eb34e6e2bbca81d7b  docs/superpowers/reports/2026-12-20-billing-cleanup.md
9f9cb8db8772881e492e47e35a49a74892b7087d35934f702a0be1c1e97a0b57  docs/superpowers/reports/2026-12-20-billing-engines.md
fc82a06b04b88001770c7a258bcaa7e480a794217a5490b40d8c06829168dfe3  docs/superpowers/reports/2026-12-20-billing-selection.md
dd7a56a66d977f612dc76ecd5cafcddb7549226c4648872201a6560be52bbe11  docs/superpowers/reports/2026-12-20-meteroid.md
0b038ad9d275dddacd3161ebfe0cb545701ec118cae7dfdba3c128760bc53b05  docs/superpowers/reports/2026-12-20-omniroute.md
4b2f942f4efdededbde46dca8749a17abd7b0508e669fb6487c9d5ac1745ea56  docs/superpowers/reports/2026-12-20-refref.md
fbc925b5d08004a544ddd20082f95dd07c64d5e524947ba73c8fe5e3ac1c33a4  docs/superpowers/reports/2026-12-26-administration-comparison.md
c016b3e230d69047517e0ebf321c61296f5744254a6df4de7df9b253360eabd6  docs/superpowers/specs/2026-12-20-api-governance-design.md
540ead88ffedc25c8ec53e7649c7cb3b72aeb651f367e42e85e39b822775fe78  docs/superpowers/specs/2026-12-20-meteroid-entitlements-design.md
376bdcee5f21ffb262fc8d914ea9fec723e47a3b32b679b598007c08ed7a6e81  docker-compose.meteroid-privacy.yml
49fe247bdbc12090636f62bddfe3d52ec388377e0de479b59a8ed61ab353fc6a  docker-compose.nocobase3-privacy.yml
```

</details>

## 6. Как повторить сравнение без работы в main

В одноразовом bare-клоне без исполнения кода, получив указанные объекты из официальных источников (имена F/U обозначают SHA, не абсолютные пути), выполнить:

```sh
F=3c7a0d0a451d11775af01e9c546d1c5fa4b31686
U=3ea17bf7766e6e3a34aa70f9742c40ba4bc64827
B=$(git merge-base --all "$F" "$U")
git rev-list --left-right --count "$F...$U"
git log --reverse --format='%H %P %aI %G? %s' "$B..$F"
git log --format='%H %P %aI %G? %s' "$B..$U"
git diff --find-renames --shortstat "$B" "$F"
git diff --find-renames --name-status "$B" "$U"
git diff --find-renames --shortstat "$F" "$U"
git ls-tree -r "$B"; git ls-tree -r "$F"; git ls-tree -r "$U"
git merge-tree --write-tree --name-only --messages "$F" "$U" >result
```

В данном случае последняя команда возвращает 1; первая строка `result` — виртуальный tree, далее пути до пустой строки, затем сообщения. Проверить `git show "$(head -n 1 result):packages/coredb/drizzle/meta/_journal.json"`. Эти команды для анализа, не инструкция применения журнала. Перед реализацией обновить сравнение [по P01](../plans/2026-12-26-refref-01-lineage.md). Изменилось содержимое H, F или U — не использовать старое число конфликтов, план или SHA как автоматический допуск.
